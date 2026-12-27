import { render, screen, fireEvent, waitFor, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import en from "@/i18n/messages/en.json"
import { defaultSandboxCapabilities } from "@/lib/sandbox/connection-capabilities"
import type { SandboxConnectionRow } from "@cognia/plugin-contract/types/sandbox/index"

const actions = {
  create: jest.fn().mockResolvedValue("new-id"),
  provision: jest.fn().mockResolvedValue(undefined),
  start: jest.fn().mockResolvedValue(undefined),
  suspend: jest.fn().mockResolvedValue(undefined),
  resume: jest.fn().mockResolvedValue(undefined),
  stop: jest.fn().mockResolvedValue(undefined),
  refreshHealth: jest.fn().mockResolvedValue(undefined),
  remove: jest.fn().mockResolvedValue(undefined),
}

let connections: unknown[] = []

jest.mock("@/hooks/automation/use-sandbox-connections", () => ({
  useSandboxConnections: () => ({ connections, update: jest.fn(), ...actions }),
}))

jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
jest.mock("./managed-desktop-settings", () => ({
  ManagedDesktopSettings: () => <div data-testid="managed-desktop-settings" />,
}))
jest.mock("./sandbox-desktop-viewer", () => ({ SandboxDesktopViewer: () => null }))
const mockPickDirectory = jest.fn()
jest.mock("@/lib/files/file-bridge", () => ({
  pickDirectory: (...args: unknown[]) => mockPickDirectory(...args),
}))

import { SandboxConnectionsTab } from "@/components/settings/automation/sandbox-connections-tab"

function renderTab() {
  return render(
    <NextIntlClientProvider locale="en" messages={en as Record<string, unknown>}>
      <SandboxConnectionsTab />
    </NextIntlClientProvider>
  )
}

function dockerRow(overrides: Partial<SandboxConnectionRow> = {}) {
  return {
    id: "c1",
    name: "home",
    provider: "docker",
    driver: "computer-server",
    config: { provider: "docker", image: "img", host: "127.0.0.1", port: 0 },
    state: "uninitialized",
    capabilities: defaultSandboxCapabilities("docker", "computer-server"),
    lastHealthStatus: "unknown",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  connections = []
})

test("renders an existing connection row with its status", () => {
  connections = [
    dockerRow({
      name: "home-docker",
      config: {
        provider: "docker",
        image: "ghcr.io/trycua/cua-xfce:latest",
        host: "127.0.0.1",
        port: 49160,
      },
      state: "running",
      lastHealthStatus: "ok",
    }),
  ]
  renderTab()
  expect(screen.getByText("home-docker")).toBeInTheDocument()
  // Lifecycle state and health are different questions, so they must not
  // render the same word. "Running" is the machine, "Reachable" is the probe.
  expect(screen.getByTestId("sandbox-state-c1")).toHaveTextContent("Running")
  expect(screen.getByText("Reachable")).toBeInTheDocument()
})

test("shows lifecycle state separately from health", () => {
  // A suspended machine is perfectly fine, and a running one can still be
  // unreachable. One badge cannot answer both questions.
  connections = [dockerRow({ state: "suspended", lastHealthStatus: "unknown" })]
  renderTab()
  const badge = screen.getByTestId("sandbox-state-c1")
  expect(badge).toHaveAttribute("data-state", "suspended")
  expect(badge).toHaveTextContent("Suspended")
  expect(screen.getByText("Unknown")).toBeInTheDocument()
})

test("add flow creates a connection with the typed name and F12 non-zero CPU/RAM defaults", async () => {
  renderTab()
  fireEvent.click(screen.getByText("Add connection"))
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "lab" } })
  fireEvent.click(screen.getByText("Save"))
  await waitFor(() =>
    expect(actions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "lab",
        image: "cognia-cua-desktop:0.3.46-3",
        cpus: "2.0",
        memoryMb: 4096,
      })
    )
  )
})

test("Selkies streaming is opt-in behind the licence notice and switches the image", async () => {
  renderTab()
  fireEvent.click(screen.getByText("Add connection"))
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "lab" } })
  const toggle = screen.getByRole("switch", { name: "Stream with Selkies" })
  fireEvent.click(toggle)
  expect(await screen.findByText("Build a desktop that includes GPL encoders?")).toBeInTheDocument()
  // Declining keeps the built-in image.
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
  await waitFor(() =>
    expect(screen.getByLabelText("Docker image")).toHaveValue("cognia-cua-desktop:0.3.46-3")
  )
  fireEvent.click(toggle)
  fireEvent.click(await screen.findByRole("button", { name: "Build with Selkies" }))
  await waitFor(() =>
    expect(screen.getByLabelText("Docker image")).toHaveValue(
      "cognia-cua-desktop:0.3.46-3-selkies-2.0.0-2"
    )
  )
  expect(toggle).toBeChecked()
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  fireEvent.change(screen.getByLabelText("Network mode"), { target: { value: "bridge" } })
  fireEvent.click(screen.getByText("Save"))
  await waitFor(() =>
    expect(actions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        image: "cognia-cua-desktop:0.3.46-3-selkies-2.0.0-2",
        networkMode: "bridge",
      })
    )
  )
})

test("turning Selkies off goes straight back to the built-in image", async () => {
  renderTab()
  fireEvent.click(screen.getByText("Add connection"))
  fireEvent.change(screen.getByLabelText("Docker image"), {
    target: { value: "cognia-cua-desktop:0.3.46-3-selkies-2.0.0-2" },
  })
  const toggle = screen.getByRole("switch", { name: "Stream with Selkies" })
  expect(toggle).toBeChecked()
  fireEvent.click(toggle)
  expect(screen.getByLabelText("Docker image")).toHaveValue("cognia-cua-desktop:0.3.46-3")
  expect(screen.queryByText("Build a desktop that includes GPL encoders?")).not.toBeInTheDocument()
})

test("add flow freezes the container policy onto the new machine", async () => {
  renderTab()
  fireEvent.click(screen.getByText("Add connection"))
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "confined" } })
  fireEvent.change(screen.getByLabelText("Network mode"), { target: { value: "none" } })
  fireEvent.change(screen.getByLabelText("CPU limit"), { target: { value: "1.5" } })
  fireEvent.change(screen.getByLabelText("Memory limit (MiB)"), { target: { value: "2048" } })
  fireEvent.change(screen.getByLabelText("Host directory to mount"), {
    target: { value: "/host/ws" },
  })
  fireEvent.click(screen.getByText("Save"))
  await waitFor(() =>
    expect(actions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        networkMode: "none",
        cpus: "1.5",
        memoryMb: 2048,
        workspaceMount: { hostPath: "/host/ws", containerPath: "/workspace" },
      })
    )
  )
})

test("rejects settings the native desktop cannot admit", () => {
  renderTab()
  fireEvent.click(screen.getByText("Add connection"))
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "lab" } })
  const save = screen.getByRole("button", { name: "Save" })
  for (const [name, value] of [
    ["CPU limit", "2.1"],
    ["Memory limit (MiB)", "4097"],
    ["Network mode", "host"],
  ]) {
    const input = screen.getByLabelText(name)
    fireEvent.change(input, { target: { value } })
    expect(save).toBeDisabled()
    fireEvent.change(input, { target: { value: "" } })
    expect(save).toBeEnabled()
  }
})

test("a half-specified mount is dropped rather than guessed", async () => {
  renderTab()
  fireEvent.click(screen.getByText("Add connection"))
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "partial" } })
  fireEvent.change(screen.getByLabelText("Path inside the machine"), { target: { value: "" } })
  fireEvent.change(screen.getByLabelText("Host directory to mount"), {
    target: { value: "/host/ws" },
  })
  fireEvent.click(screen.getByText("Save"))
  await waitFor(() => expect(actions.create).toHaveBeenCalled())
  expect(actions.create.mock.calls[0][0]).not.toHaveProperty("workspaceMount")
})

test("lifecycle actions live behind Manage and reach the hook", async () => {
  connections = [dockerRow({ state: "uninitialized" })]
  renderTab()
  fireEvent.click(screen.getByTestId("sandbox-manage-c1"))
  fireEvent.click(await screen.findByTestId("sandbox-action-start"))
  await waitFor(() => expect(actions.start).toHaveBeenCalledWith("c1"))
})

test("renders imported cloud and Lume config without exposing unsupported actions", async () => {
  connections = [
    {
      id: "cloud",
      name: "cloud desk",
      provider: "cua-cloud",
      driver: "cua-driver",
      config: { provider: "cua-cloud", instanceName: "desk-1", region: "us-west" },
      state: "stopped",
      capabilities: defaultSandboxCapabilities("cua-cloud", "cua-driver"),
      lastHealthStatus: "unknown",
      createdAt: 1,
      updatedAt: 1,
    },
  ]

  renderTab()
  expect(screen.getByText("desk-1")).toBeInTheDocument()

  // The row is still manageable, because hiding it would leave the operator
  // with a connection they cannot inspect or delete. Every action inside is
  // disabled instead, with the reason stated.
  fireEvent.click(screen.getByTestId("sandbox-manage-cloud"))
  const detail = await screen.findByTestId("sandbox-connection-detail")
  for (const button of detail.querySelectorAll("button[data-testid^='sandbox-action-']")) {
    expect(button).toBeDisabled()
  }
})

test("draws its own Card title in Settings", () => {
  renderTab()
  expect(screen.getByText(en.automation.sandboxConnections.title)).toBeInTheDocument()
})

/**
 * The device console titles the registry with its own section heading, so the
 * embedded copy draws no second title and no Card around itself — while rows,
 * the add flow and Manage behave exactly as they do in Settings.
 */
test("renders bare inside a host that already titles it", () => {
  connections = [dockerRow()]
  render(
    <NextIntlClientProvider locale="en" messages={en as Record<string, unknown>}>
      <SandboxConnectionsTab framed={false} />
    </NextIntlClientProvider>
  )
  expect(screen.queryByText(en.automation.sandboxConnections.title)).not.toBeInTheDocument()
  expect(screen.getByText(en.automation.sandboxConnections.description)).toBeInTheDocument()
  expect(screen.queryByText("home")).toBeInTheDocument()
  expect(document.querySelector('[data-slot="card"]')).toBeNull()
  expect(screen.getByTestId("sandbox-manage-c1")).toBeInTheDocument()
})

test("keeps the empty line at the host's body size when unframed", () => {
  const { unmount } = render(
    <NextIntlClientProvider locale="en" messages={en as Record<string, unknown>}>
      <SandboxConnectionsTab framed={false} />
    </NextIntlClientProvider>
  )
  expect(screen.getByTestId("sandbox-connection-empty")).toHaveClass("text-xs")
  unmount()
  renderTab()
  expect(screen.getByTestId("sandbox-connection-empty")).toHaveClass("text-sm")
})

/**
 * The mount's host path is resolved by the Docker daemon, so the native
 * folder picker (the one adding a workspace uses) is offered only while that
 * daemon is this machine. For a remote daemon this Mac's folders are the wrong
 * ones, and the path is typed.
 */
test("picks the mount folder natively only while the Docker daemon is local", async () => {
  const s = en.automation.sandboxConnections
  renderTab()
  fireEvent.click(screen.getByRole("button", { name: s.addConnection }))
  // Lume's own path fields render below with their own Browse buttons.
  const mountField = () => screen.getByLabelText(s.workspaceHostPath).parentElement as HTMLElement
  mockPickDirectory.mockResolvedValue("/Users/me/project")
  fireEvent.click(within(mountField()).getByRole("button", { name: s.browse }))
  await waitFor(() =>
    expect(screen.getByLabelText(s.workspaceHostPath)).toHaveValue("/Users/me/project")
  )
  fireEvent.change(screen.getByLabelText(s.host), { target: { value: "10.0.0.8" } })
  expect(within(mountField()).queryByRole("button", { name: s.browse })).not.toBeInTheDocument()
  expect(screen.getByLabelText(s.workspaceHostPath)).toHaveValue("/Users/me/project")
})

test("wires the managed desktop settings into the existing registry", () => {
  renderTab()
  expect(screen.getByTestId("managed-desktop-settings")).toBeInTheDocument()
})

test("remote managed-only presentation never offers or reads local Docker connections", () => {
  connections = [dockerRow({ name: "local Docker must stay local" })]
  render(
    <NextIntlClientProvider locale="en" messages={en as Record<string, unknown>}>
      <SandboxConnectionsTab
        managedOnly
        managedDesktopTarget={{ kind: "remote", hostId: "host-b" }}
      />
    </NextIntlClientProvider>
  )
  expect(screen.getByTestId("managed-desktop-settings")).toBeInTheDocument()
  expect(screen.queryByText("local Docker must stay local")).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Add connection" })).not.toBeInTheDocument()
})
