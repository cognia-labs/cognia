import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { DiscoveryOverview, DiscoveryRecords } from "@/lib/plugin/discovery/protocol"

const mockPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock("next/dynamic", () => () => {
  const ProviderForm = ({ prefill }: { prefill: object }) => (
    <div data-testid="provider-form">{JSON.stringify(prefill)}</div>
  )
  return ProviderForm
})
const mockRecords = jest.fn()
const mockChange = jest.fn()
jest.mock("@/lib/plugin/discovery/client", () => ({
  ...jest.requireActual("@/lib/plugin/discovery/client"),
  readDiscoveryRecordsOf: (...args: unknown[]) => mockRecords(...args),
  changeDiscovery: (...args: unknown[]) => mockChange(...args),
}))
const mockOpenFolder = jest.fn()
jest.mock("@/lib/workspace/host-approved-fs", () => ({
  registerApprovedWorkspaceOnHost: (...args: unknown[]) => mockOpenFolder(...args),
}))
let mockSshHosts: { id: string; name: string; host: string }[] = []
jest.mock("@/lib/terminal/saved-ssh-hosts", () => ({ useSavedSshHosts: () => mockSshHosts }))
let mockOrigins = new Set<string>()
const mockAddModels = jest.fn()
jest.mock("@/hooks/devices/use-model-sources", () => ({
  useModelSources: () => ({ origins: mockOrigins, add: mockAddModels }),
}))
const mockToast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToast.success(...args),
    error: (...args: unknown[]) => mockToast.error(...args),
  },
}))
type DialogProps = Record<string, unknown> & {
  onAdded: (added: object) => void
  onClose: (value?: boolean) => void
}
const mockDialogs: Record<string, DialogProps> = {}
const mockDialog = (name: string) =>
  function Dialog(props: DialogProps) {
    mockDialogs[name] = props
    return <div data-testid={`dialog-${name}`} />
  }
jest.mock("@/components/plugins/endpoints/add-endpoint-dialog", () => ({
  AddEndpointDialog: (props: DialogProps) => mockDialog("add")(props),
}))
jest.mock("@/components/plugins/endpoints/endpoint-sign-in-dialog", () => ({
  EndpointSignInDialog: (props: DialogProps) => mockDialog("sign-in")(props),
}))
jest.mock("./record-action-dialog", () => ({
  RecordActionDialog: (props: DialogProps) => mockDialog("action")(props),
}))

import {
  answered,
  demoOverview,
  demoRow,
  httpRecords,
  httpSource,
  mcpSource,
  programRecords,
  programSource,
} from "./fixtures"
import { OtherToolsSection } from "./other-tools-section"

const reload = jest.fn()
const answers = (of: Record<string, DiscoveryRecords>) =>
  mockRecords.mockImplementation(async (_host, { endpointId }) => of[endpointId])
const show = async (change: object = {}, overview: DiscoveryOverview = demoOverview) => {
  const view = render(
    <OtherToolsSection
      row={demoRow()}
      host={null}
      overview={overview}
      reload={reload}
      {...change}
    />
  )
  await act(async () => undefined)
  return view
}
const group = (id: string) => within(screen.getByTestId(`other-tools-${id}`))
const press = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }))

beforeEach(() => {
  jest.clearAllMocks()
  mockSshHosts = []
  mockOrigins = new Set()
  mockChange.mockReset().mockResolvedValue(null)
  answers({ "orca-1": answered(programRecords), "models-1": answered(httpRecords) })
})

it("groups what was found by what it is for", async () => {
  await show()
  expect(group("services").getByText("Ollama")).toBeInTheDocument()
  expect(group("folders").getByText("payments-retry")).toBeInTheDocument()
  expect(group("hosts").getByText("build-mac", { selector: "[title]" })).toBeInTheDocument()
  expect(group("hosts").getByText("Studio")).toBeInTheDocument()
  // The one that is open in Cognia already waits behind the last line.
  expect(screen.queryByText("checkout")).not.toBeInTheDocument()
  await press(/^1 more .* already in use in Cognia$/)
  expect(screen.getByText("checkout")).toBeInTheDocument()
  // T3 Code asks for a sign-in, so it was not read.
  expect(mockRecords).toHaveBeenCalledTimes(2)
  expect(within(screen.getByTestId("source-t3-1")).getByText("sign-in needed")).toBeInTheDocument()
})

it("keeps the other groups when one source fails", async () => {
  answers({
    "orca-1": { records: [], complete: false, failure: { code: "not-running" } },
    "models-1": answered(httpRecords),
  })
  await show()
  const chip = within(screen.getByTestId("source-orca-1"))
  expect(chip.getByText("not running")).toBeInTheDocument()
  expect(group("services").getByText("Ollama")).toBeInTheDocument()
  await userEvent.click(chip.getByRole("button", { name: "Try again" }))
  expect(mockRecords.mock.calls.at(-1)).toMatchObject([
    null,
    { endpointId: "orca-1" },
    { refresh: true },
  ])
})

it("says that there is nothing only when a source was read", async () => {
  answers({ "orca-1": answered([]), "models-1": answered([]) })
  const { unmount } = await show()
  expect(screen.getByText("The sources have nothing to show right now.")).toBeInTheDocument()
  unmount()
  const failure = { records: [], complete: false, failure: { code: "unreachable" as const } }
  answers({ "orca-1": failure, "models-1": failure })
  await show()
  expect(screen.queryByText("The sources have nothing to show right now.")).not.toBeInTheDocument()
})

it("starts with one sentence and the way to add a tool", async () => {
  const { unmount } = await show({}, { ...demoOverview, sources: [] })
  expect(screen.getByText(/Add a tool, and what it already has on Studio Mac/)).toBeInTheDocument()
  expect(screen.queryByTestId("other-tools-services")).not.toBeInTheDocument()
  await press("Add a source")
  await userEvent.click(screen.getByRole("menuitem", { name: "T3 Code · T3 Code" }))
  expect(mockDialogs.add).toMatchObject({ host: null, pluginId: "demo.t3", declarationId: "t3" })
  act(() => mockDialogs.add.onAdded({ ...mcpSource, kind: "mcp" }))
  expect(reload).toHaveBeenCalled()
  expect(screen.getByTestId("dialog-sign-in")).toBeInTheDocument()
  act(() => mockDialogs["sign-in"].onClose(true))
  expect(reload).toHaveBeenCalledTimes(2)
  expect(screen.queryByTestId("dialog-sign-in")).not.toBeInTheDocument()
  unmount()
  await show({}, { ...demoOverview, kinds: demoOverview.kinds.slice(0, 1), sources: [] })
  await press("Add a source")
  expect(mockDialogs.add).toMatchObject({ pluginId: "demo.orca" })
})

it("says that Windows is not supported yet, without a way in", async () => {
  await show({}, { ...demoOverview, supported: false, sources: [] })
  expect(screen.getByText("Sources are not available on Windows yet.")).toBeInTheDocument()
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
})

it("opens a folder as a workspace and looks again", async () => {
  mockOpenFolder.mockResolvedValueOnce({ id: "ws-2", name: "payments-retry" })
  await show()
  await press("Open")
  expect(mockOpenFolder).toHaveBeenCalledWith("/work/payments-retry", "payments-retry")
  await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("payments-retry is open."))
  expect(reload).toHaveBeenCalled()
  mockOpenFolder.mockResolvedValueOnce(null)
  await press("Open")
  await waitFor(() => expect(mockToast.error).toHaveBeenCalled())
})

it("adds a model source, or starts the form when that is not enough", async () => {
  await show()
  mockAddModels.mockResolvedValueOnce(null)
  await press("Add as model source")
  await waitFor(() => expect(mockToast.success).toHaveBeenCalled())
  mockToast.success.mock.calls[0][1].action.onClick()
  expect(mockPush).toHaveBeenCalledWith(expect.stringContaining("provider=ollama"))
  mockAddModels.mockResolvedValueOnce({ customName: "Ollama" })
  await press("Add as model source")
  expect(await screen.findByTestId("provider-form")).toHaveTextContent("Ollama")
  mockAddModels.mockRejectedValueOnce(new Error("locked"))
  await press("Add as model source")
  await waitFor(() => expect(mockToast.error).toHaveBeenCalled())
})

it("folds away the model source and the SSH host that this device has", async () => {
  mockOrigins = new Set(["http://127.0.0.1:11434"])
  mockSshHosts = [{ id: "ssh-1", name: "build-mac", host: "10.0.0.5" }]
  await show()
  expect(screen.queryByTestId("other-tools-services")).not.toBeInTheDocument()
  expect(screen.getByRole("button", { name: /3 more are already/ })).toBeInTheDocument()
})

it("only shows another Host while Cognia does not work on it", async () => {
  mockSshHosts = [{ id: "ssh-1", name: "build-mac", host: "10.0.0.5" }]
  const row = demoRow({ ref: "host:h1", kind: "remote-host", hostId: "h1", label: "Studio" })
  row.runtime = { ...row.runtime, isRoutingTarget: false }
  await show({ row, host: "h1" })
  expect(screen.getByText(/Switch to Studio to open folders/)).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Open" })).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Add as model source" })).not.toBeInTheDocument()
  // The same SSH name there may be another machine.
  expect(group("hosts").getAllByText("build-mac").length).toBeGreaterThan(0)
  expect(screen.queryByRole("link")).not.toBeInTheDocument()
})

it("removes a source after a question that says what stays", async () => {
  await show()
  await press(/^T3 Code, sign-in needed/)
  await userEvent.click(screen.getByRole("menuitem", { name: "Remove…" }))
  expect(screen.getByText(/forgets the sign-in. T3 Code itself is not changed/)).toBeInTheDocument()
  expect(mockChange).not.toHaveBeenCalled()
  await press("Remove")
  expect(mockChange).toHaveBeenCalledWith(null, {
    op: "remove",
    pluginId: "demo.t3",
    endpointId: "t3-1",
  })
  await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("T3 Code was removed."))
  expect(reload).toHaveBeenCalled()
})

it("says that a source may still be there when the Host did not answer", async () => {
  mockChange.mockRejectedValueOnce(new Error("offline"))
  await show()
  await press(/^T3 Code, sign-in needed/)
  await userEvent.click(screen.getByRole("menuitem", { name: "Remove…" }))
  await press("Remove")
  await waitFor(() =>
    expect(mockToast.error).toHaveBeenCalledWith(expect.stringContaining("did not answer"))
  )
  expect(reload).toHaveBeenCalled()
})

it("asks for the action of a plugin and reads the source again after it", async () => {
  await show()
  await press("More for payments-retry")
  await userEvent.click(screen.getByRole("menuitem", { name: "Archive · Orca" }))
  expect(mockDialogs.action).toMatchObject({ action: programSource.actions[0] })
  const before = mockRecords.mock.calls.length
  await act(async () => mockDialogs.action.onClose(true))
  expect(mockRecords.mock.calls.length).toBe(before + 1)
  expect(screen.queryByTestId("dialog-action")).not.toBeInTheDocument()
})

it("gives another place to a source without losing it", async () => {
  await show({}, { ...demoOverview, sources: [{ ...httpSource, state: "missing" }] })
  await press("Choose again")
  expect(mockDialogs.add).toMatchObject({ replaces: "models-1", declarationId: "ollama" })
})
