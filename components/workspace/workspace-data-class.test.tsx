import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  normalizeRouterFusionSettings,
  type RouterFusionSettings,
} from "@cognia/router-fusion/settings/settings"

type State = { settings: Record<string, unknown> }
const mockState: { current: State } = { current: { settings: {} } }
const mockToast = { error: jest.fn() }

const mockUseRouterFusionSettings = jest.fn(() =>
  normalizeRouterFusionSettings(mockState.current.settings.routerFusion)
)
jest.mock("@/lib/router-fusion/settings/save-router-fusion-settings", () => ({
  saveRouterFusionSettings: jest.fn(),
  useRouterFusionSettings: () => mockUseRouterFusionSettings(),
}))
jest.mock("sonner", () => ({
  toast: { error: (...args: unknown[]) => mockToast.error(...args) },
}))

import { WorkspaceDataClass } from "./workspace-data-class"

type Patch =
  Partial<RouterFusionSettings> | ((current: RouterFusionSettings) => Partial<RouterFusionSettings>)

function fakeSave() {
  return jest.fn(async (patch: Patch) => {
    const current = normalizeRouterFusionSettings(mockState.current.settings.routerFusion)
    const next = normalizeRouterFusionSettings({
      ...current,
      ...(typeof patch === "function" ? patch(current) : patch),
    })
    mockState.current = { settings: { ...mockState.current.settings, routerFusion: next } }
    return next
  })
}

function withRouterFusion(routerFusion: Record<string, unknown>) {
  mockState.current = { settings: { routerFusion } }
}

function stored(): Record<string, string> {
  return normalizeRouterFusionSettings(mockState.current.settings.routerFusion)
    .dataClassByWorkspaceId
}

beforeEach(() => {
  mockToast.error.mockReset()
  withRouterFusion({})
})

describe("WorkspaceDataClass", () => {
  it("shows the account default when the workspace has no label of its own", () => {
    render(<WorkspaceDataClass projectId="w1" save={fakeSave()} />)
    expect(screen.getByRole("combobox", { name: "Workspace data class" })).toHaveTextContent(
      "Account default (Internal)"
    )
    expect(screen.getByTestId("workspace-data-class")).toHaveTextContent(
      "Router + Fusion sends this workspace's content only to providers its class allows"
    )
  })

  it("offers only the classes above the account default, and raises the workspace to one", async () => {
    const user = userEvent.setup()
    const save = fakeSave()
    render(<WorkspaceDataClass projectId="w1" save={save} />)
    await user.click(screen.getByRole("combobox", { name: "Workspace data class" }))
    expect(screen.queryByRole("option", { name: "Public" })).toBeNull()
    expect(screen.queryByRole("option", { name: "Internal" })).toBeNull()
    await user.click(screen.getByRole("option", { name: "Restricted" }))
    await waitFor(() => expect(stored()).toEqual({ w1: "restricted" }))
  })

  it("keeps other workspaces' labels and clears its own back to the default", async () => {
    withRouterFusion({ dataClassByWorkspaceId: { w1: "restricted", w2: "restricted" } })
    const user = userEvent.setup()
    render(<WorkspaceDataClass projectId="w1" save={fakeSave()} />)
    expect(screen.getByRole("combobox", { name: "Workspace data class" })).toHaveTextContent(
      "Restricted"
    )
    await user.click(screen.getByRole("combobox", { name: "Workspace data class" }))
    await user.click(screen.getByRole("option", { name: "Account default (Internal)" }))
    await waitFor(() => expect(stored()).toEqual({ w2: "restricted" }))
  })

  it("reads a label the account default already covers as the default", () => {
    withRouterFusion({
      defaultDataClass: "restricted",
      dataClassByWorkspaceId: { w1: "restricted" },
    })
    render(<WorkspaceDataClass projectId="w1" save={fakeSave()} />)
    expect(screen.getByRole("combobox", { name: "Workspace data class" })).toHaveTextContent(
      "Account default (Restricted)"
    )
  })

  it("says so when the label cannot be saved", async () => {
    const user = userEvent.setup()
    const save = jest.fn(async () => {
      throw new Error("disk full")
    })
    render(<WorkspaceDataClass projectId="w1" save={save} />)
    await user.click(screen.getByRole("combobox", { name: "Workspace data class" }))
    await user.click(screen.getByRole("option", { name: "Restricted" }))
    await waitFor(() =>
      expect(mockToast.error).toHaveBeenCalledWith("The workspace data class was not saved.")
    )
  })
})
