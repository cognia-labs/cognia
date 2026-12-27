/** @jest-environment jsdom */

import { act, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { processRecord } from "@/lib/plugin/persistent-processes/test-record"

const mockNative = { supported: jest.fn(), approvals: jest.fn(), withdraw: jest.fn() }
jest.mock("@/lib/plugin/persistent-processes/client", () => ({
  ...jest.requireActual("@/lib/plugin/persistent-processes/client"),
  persistentProcessesSupported: () => mockNative.supported(),
  listPersistentProcessApprovals: (id: string) => mockNative.approvals(id),
  withdrawPersistentProcessApprovals: (id: string) => mockNative.withdraw(id),
}))
jest.mock("@/lib/plugin/persistent-processes/store", () => ({
  ...jest.requireActual("@/lib/plugin/persistent-processes/store"),
  refreshPersistentProcesses: async () => [],
}))
const mockToast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (text: string) => mockToast.success(text),
    error: (text: string) => mockToast.error(text),
  },
}))

import { usePersistentProcessStore } from "@/lib/plugin/persistent-processes/store"
import { PluginPersistentProcessesSection } from "./plugin-persistent-processes-section"

const manifest = {
  id: "demo",
  persistentProcesses: [
    { id: "api", label: "API server", scope: "workspace", exposure: "network" },
    { id: "store", label: "Store", scope: "app" },
  ],
} as unknown as PluginManifest

async function show(of = manifest) {
  const view = render(<PluginPersistentProcessesSection pluginId="demo" manifest={of} />)
  await act(async () => {})
  return view
}

beforeEach(() => {
  jest.resetAllMocks()
  mockNative.supported.mockResolvedValue(true)
  mockNative.approvals.mockResolvedValue([
    { declarationId: "api", root: "/work", approvedAt: 3 },
    { declarationId: "store", root: "/data/demo", approvedAt: 2 },
    { declarationId: null, root: "/old", approvedAt: 1 },
  ])
  usePersistentProcessStore.setState({ records: {} })
})

describe("PluginPersistentProcessesSection", () => {
  it("is not there for a plugin without persistent processes", async () => {
    const { container } = await show({ id: "demo" } as PluginManifest)
    expect(container).toBeEmptyDOMElement()
  })

  it("lists what the plugin may start and where the user agreed to it", async () => {
    usePersistentProcessStore.setState({
      records: {
        i1: processRecord(),
        i2: processRecord({ instanceId: "i2", state: "exited" }),
        i3: processRecord({ instanceId: "i3", ownerId: "other" }),
      },
    })
    await show()
    expect(screen.getByText("Experimental")).toBeInTheDocument()
    expect(screen.getByText("Open to the network")).toBeInTheDocument()
    expect(screen.getByText("1 running")).toBeInTheDocument()
    const agreed = within(screen.getByTestId("process-approvals"))
    expect(agreed.getByText("/work")).toBeInTheDocument()
    expect(agreed.getByText("One for this computer")).toBeInTheDocument()
    expect(agreed.getByText("An earlier version of a process, in /old")).toBeInTheDocument()
  })

  it("withdraws, and says so", async () => {
    const user = userEvent.setup()
    await show()
    await user.click(screen.getByRole("button", { name: "Withdraw" }))
    expect(mockNative.withdraw).toHaveBeenCalledWith("demo")
    expect(mockToast.success).toHaveBeenCalledWith("Cognia asks again before the next start.")
    expect(screen.getByText("You have not agreed to any start yet.")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Withdraw" })).not.toBeInTheDocument()
  })

  it("keeps the list when withdrawing fails", async () => {
    const user = userEvent.setup()
    mockNative.withdraw.mockRejectedValue(new Error("locked"))
    await show()
    await user.click(screen.getByRole("button", { name: "Withdraw" }))
    expect(mockToast.error).toHaveBeenCalledWith("Could not withdraw: locked")
    expect(screen.getByTestId("process-approvals")).toBeInTheDocument()
  })

  it("reads the list again after a start", async () => {
    mockNative.approvals.mockResolvedValueOnce([])
    await show()
    expect(screen.getByText("You have not agreed to any start yet.")).toBeInTheDocument()
    await act(async () => usePersistentProcessStore.setState({ records: { i1: processRecord() } }))
    expect(screen.getByTestId("process-approvals")).toBeInTheDocument()
  })

  it("says where these processes run on a system without them", async () => {
    mockNative.supported.mockResolvedValue(false)
    await show()
    expect(screen.getByText(/desktop app on macOS and Linux/)).toBeInTheDocument()
    expect(mockNative.approvals).not.toHaveBeenCalled()
    expect(screen.queryByText("Allowed to start")).not.toBeInTheDocument()
  })
})
