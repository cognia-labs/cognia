/** @jest-environment jsdom */

import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { ContextResource } from "@cognia/plugin-contract/types/context-workbench"
import type { PluginProcessContextPanelDef } from "@cognia/plugin-contract/types/plugin/plugin-context-panel"
import {
  PersistentProcessError,
  type PersistentProcessRecord,
} from "@/lib/plugin/persistent-processes/client"
import { processRecord } from "@/lib/plugin/persistent-processes/test-record"

const mockNative = { supported: jest.fn(), approval: jest.fn() }
jest.mock("@/lib/plugin/persistent-processes/client", () => ({
  ...jest.requireActual("@/lib/plugin/persistent-processes/client"),
  persistentProcessesSupported: () => mockNative.supported(),
  readPersistentProcessApproval: (...args: unknown[]) => mockNative.approval(...args),
}))
jest.mock("@/lib/plugin/persistent-processes/store", () => ({
  ...jest.requireActual("@/lib/plugin/persistent-processes/store"),
  refreshPersistentProcesses: async () => [],
}))
const mockStart = jest.fn()
jest.mock("@/lib/plugin/persistent-processes/start", () => ({
  startPersistentProcess: (...args: unknown[]) => mockStart(...args),
}))
const mockMayRestart = jest.fn()
jest.mock("@/lib/plugin/persistent-processes/controls", () => ({
  mayRestartProcess: () => mockMayRestart(),
  processPluginOf: (id: string) => ({ id, manifest: {}, path: "/plugins/demo" }),
}))
const mockRunsHere = jest.fn()
jest.mock("@/lib/plugin/persistent-processes/place", () => ({
  sessionRunsHere: (id: string) => mockRunsHere(id),
}))
const mockRoot = jest.fn()
jest.mock("@/lib/plugin/core/invocation-root", () => ({
  resolveSessionRoot: (id: string) => mockRoot(id),
}))
const mockTool = jest.fn()
jest.mock("@/lib/plugin/core/invoke-plugin-tool", () => ({
  invokePluginTool: (...args: unknown[]) => mockTool(...args),
}))
let mockWorkspace: unknown = null
jest.mock("@/hooks/context-workbench/use-workspace-panel-availability", () => ({
  useWorkspacePanelAvailability: () => ({ host: null, workspace: mockWorkspace }),
}))
jest.mock("@/components/context-workbench/context-panel-unavailable", () => ({
  ContextPanelUnavailable: ({ unavailability }: { unavailability: { reason: string } }) => (
    <p>unavailable: {unavailability.reason}</p>
  ),
}))
jest.mock("@/components/plugins/plugin-surface", () => ({
  PluginSurface: ({ children }: { children: React.ReactNode }) => children,
}))
jest.mock("./persistent-process-view", () => ({
  PersistentProcessView: ({
    instanceId,
    active,
    onRestart,
  }: {
    instanceId: string
    active: boolean
    onRestart?: () => void
  }) => (
    <div data-testid="view" data-active={active}>
      {instanceId}
      {onRestart ? <button onClick={onRestart}>plugin restart</button> : null}
    </div>
  ),
}))

import {
  clearProcessUses,
  noteProcessUse,
  processBadge,
} from "@/lib/plugin/persistent-processes/conversations"
import { usePersistentProcessStore } from "@/lib/plugin/persistent-processes/store"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"
import { conversationOfResource, createProcessContextPanelRenderer } from "./process-context-panel"

const definition: PluginProcessContextPanelDef = {
  id: "server",
  kind: "process",
  process: "api",
  resourceKinds: ["session"],
  activity: "preview-run",
  label: "API server",
  labelKey: "panel.server",
}
const session = (sessionId = "s1"): ContextResource => ({
  kind: "session",
  sessionId,
  capabilities: [],
})

function declare(scope: "workspace" | "app" = "workspace", status = "enabled") {
  usePluginStore.setState({
    plugins: {
      demo: {
        status,
        path: "/plugins/demo",
        manifest: { persistentProcesses: [{ id: "api", label: "API server", scope }] },
      },
    },
  } as never)
}
const put = (...records: PersistentProcessRecord[]) =>
  usePersistentProcessStore.setState({
    records: Object.fromEntries(records.map((record) => [record.instanceId, record])),
  })

async function show(change: Partial<PluginProcessContextPanelDef> = {}, active = true) {
  const Panel = createProcessContextPanelRenderer("demo", { ...definition, ...change })
  const at = (resource: ContextResource, inSight = active) => (
    <Panel workbenchInstanceId="w" resource={resource} active={inSight} />
  )
  const view = render(at(session()))
  await act(async () => {})
  return (resource: ContextResource, inSight?: boolean) =>
    act(async () => view.rerender(at(resource, inSight)))
}

beforeEach(() => {
  jest.resetAllMocks()
  mockWorkspace = null
  mockNative.supported.mockResolvedValue(true)
  mockNative.approval.mockResolvedValue({ approved: false, root: "/work", exposure: "loopback" })
  mockRunsHere.mockResolvedValue(true)
  mockRoot.mockResolvedValue("/link/to/work")
  mockMayRestart.mockReturnValue(true)
  declare()
  put()
  clearProcessUses()
})

describe("the process panel", () => {
  it("shows the instance of the conversation's workspace", async () => {
    put(processRecord(), processRecord({ instanceId: "other", root: "/elsewhere" }))
    await show()
    expect(screen.getByTestId("view")).toHaveTextContent("i1")
    // By the real path, which is what the Host records.
    expect(mockNative.approval).toHaveBeenCalledWith("demo", "api", "/link/to/work")
  })

  it("shows the same instance to every conversation for the scope app", async () => {
    declare("app")
    mockNative.approval.mockResolvedValue({ root: "/data/demo" })
    put(processRecord({ scope: "app", root: "/data/demo" }))
    const go = await show()
    await go(session("s2"))
    expect(screen.getByTestId("view")).toHaveTextContent("i1")
    expect(mockRoot).not.toHaveBeenCalled()
  })

  it("starts the process in the conversation's workspace", async () => {
    const user = userEvent.setup()
    await show()
    expect(screen.getByText("This process is not running.")).toBeInTheDocument()
    mockStart.mockImplementation(async () => {
      put(processRecord())
      return processRecord()
    })
    await user.click(screen.getByRole("button", { name: "Start" }))
    expect(mockStart).toHaveBeenCalledWith(expect.objectContaining({ id: "demo" }), "api", {
      workspace: { sessionId: "s1" },
    })
    expect(await screen.findByTestId("view")).toHaveTextContent("i1")
  })

  it("lets the plugin's tool start it, within the conversation", async () => {
    const user = userEvent.setup()
    await show({ startTool: "start_api" })
    await user.click(screen.getByRole("button", { name: "Start" }))
    // Not `sessionId`: that one asks for a turn that runs.
    const origin = { surfaceSessionId: "s1" }
    expect(mockTool).toHaveBeenLastCalledWith("demo", "start_api", {}, origin)

    // Only a tool that takes the resource gets it.
    const parametersSchema = { type: "object", properties: { resource: { type: "object" } } }
    usePluginStore.setState((state) => ({
      plugins: {
        demo: {
          ...state.plugins.demo,
          tools: [
            {
              name: "demo:start_api",
              pluginId: "demo",
              definition: { name: "start_api", description: "", parametersSchema },
              execute: async () => undefined,
            },
          ],
        },
      },
    }))
    await user.click(screen.getByRole("button", { name: "Start" }))
    expect(mockTool).toHaveBeenLastCalledWith(
      "demo",
      "start_api",
      { resource: session() },
      origin
    )
    expect(mockStart).not.toHaveBeenCalled()
  })

  it("does not call it a failure when the user said no to the plugin's tool", async () => {
    const user = userEvent.setup()
    await show({ startTool: "start_api" })
    const cause = new PersistentProcessError("approval_declined", "")
    mockTool.mockRejectedValueOnce(new Error("tool failed", { cause }))
    await user.click(screen.getByRole("button", { name: "Start" }))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("says why a start failed, but not that the user said no", async () => {
    const user = userEvent.setup()
    await show()
    mockStart.mockRejectedValueOnce(new PersistentProcessError("approval_declined", ""))
    await user.click(screen.getByRole("button", { name: "Start" }))
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    mockStart.mockRejectedValueOnce(new PersistentProcessError("program_not_found", "serve"))
    await user.click(screen.getByRole("button", { name: "Start" }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not start API server: The program was not found."
    )
  })

  it("asks which one of several, and remembers it for the conversation", async () => {
    const user = userEvent.setup()
    put(
      processRecord({ key: "device-1" }),
      processRecord({ instanceId: "i2", key: "device-2", state: "exited" })
    )
    const go = await show()
    await user.click(screen.getByRole("button", { name: /device-2/ }))
    expect(screen.getByTestId("view")).toHaveTextContent("i2")
    await go(session("s2"))
    expect(screen.queryByTestId("view")).not.toBeInTheDocument()
    await go(session())
    expect(screen.getByTestId("view")).toHaveTextContent("i2")
  })

  it("prefers the one that the conversation's agent started", async () => {
    put(
      processRecord({ key: "device-1" }),
      processRecord({ instanceId: "i2", key: "device-2" })
    )
    noteProcessUse("s1", processRecord({ instanceId: "i2", key: "device-2" }))
    await show()
    expect(screen.getByTestId("view")).toHaveTextContent("i2")
  })

  it("clears the mark of its tab only when it is in sight", async () => {
    put(processRecord())
    noteProcessUse("s1", processRecord())
    const go = await show({}, false)
    expect(processBadge("s1", "demo", "api")).toBe(1)
    await go(session(), true)
    await waitFor(() => expect(processBadge("s1", "demo", "api")).toBe(0))
  })

  it("restarts through the plugin only when the Host cannot", async () => {
    const user = userEvent.setup()
    put(processRecord())
    const go = await show({ startTool: "start_api" })
    expect(screen.queryByText("plugin restart")).not.toBeInTheDocument()
    mockMayRestart.mockReturnValue(false)
    await go(session())
    await user.click(screen.getByText("plugin restart"))
    expect(mockTool).toHaveBeenCalledTimes(1)
  })

  it("explains what stands in the way, and offers no button that cannot work", async () => {
    mockNative.supported.mockResolvedValue(false)
    const go = await show()
    expect(screen.getByText(/cannot run persistent processes/)).toBeInTheDocument()
    mockNative.supported.mockResolvedValue(true)
    mockRunsHere.mockResolvedValue(false)
    await go(session("s2"))
    expect(screen.getByText(/works in a sandbox or on another computer/)).toBeInTheDocument()
    mockRunsHere.mockResolvedValue(true)
    mockRoot.mockResolvedValue(undefined)
    await go(session("s3"))
    expect(screen.getByText(/not inside a workspace/)).toBeInTheDocument()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })

  it("leads to a workspace when the conversation has none", async () => {
    mockWorkspace = { reason: "no-project" }
    mockRoot.mockResolvedValue(undefined)
    await show()
    expect(screen.getByText("unavailable: no-project")).toBeInTheDocument()
  })

  it("starts in the conversation's own directory when the project has no folder", async () => {
    mockWorkspace = { reason: "project-without-root" }
    await show()
    expect(screen.queryByText(/unavailable/)).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument()
  })

  it("does not suggest a folder where one would not help", async () => {
    mockWorkspace = { reason: "project-without-root" }
    mockRunsHere.mockResolvedValue(false)
    await show()
    expect(screen.getByText(/works in a sandbox or on another computer/)).toBeInTheDocument()
  })

  it("does not need a workspace for the scope app", async () => {
    declare("app")
    mockWorkspace = { reason: "no-project" }
    await show()
    expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument()
  })
})

describe("conversationOfResource", () => {
  it("follows an artifact and a canvas document to their conversation", () => {
    useArtifactStore.setState({
      artifacts: { a: { sessionId: "s1" } },
      canvasDocuments: { d: { sessionId: null } },
    } as never)
    const of = (resource: unknown) => conversationOfResource(resource as ContextResource)
    expect(of(session("s9"))).toBe("s9")
    expect(of({ kind: "artifact", artifactId: "a" })).toBe("s1")
    expect(of({ kind: "artifact", artifactId: "gone" })).toBeUndefined()
    expect(of({ kind: "canvas-document", documentId: "d" })).toBeUndefined()
    expect(of({ kind: "workflow", workflowId: "w" })).toBeUndefined()
  })
})
