/** @jest-environment jsdom */

// Which stored config a draft belongs to: the global one, or one cogset's.

import { act, fireEvent, render, screen } from "@testing-library/react"

import type { PluginRow } from "@/lib/db/plugin-types"
import type { PluginConfigScopes } from "@/lib/plugin/cogset/config-scopes"

const save = jest.fn()
let scopes: PluginConfigScopes
let mirrored = false

jest.mock("@/hooks/plugins/use-plugin-config-scopes", () => ({
  usePluginConfigScopes: () => ({
    scopes,
    loading: false,
    error: null,
    saving: false,
    refresh: jest.fn(),
    save,
    resetField: jest.fn(),
    approveEnvReference: jest.fn(),
  }),
}))
jest.mock("@/hooks/plugins/use-cogsets", () => ({ useCogsets: () => ({ cogsets: [] }) }))
jest.mock("@/lib/plugin/core/mirrored-client", () => ({ isMirroredPluginClient: () => mirrored }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

import { PluginConfigFormBody } from "./plugin-config-form"

const plugin = {
  id: "p",
  name: "P",
  version: "1.0.0",
  type: "frontend",
  source: "local",
  path: "/p",
  enabled: true,
  capabilities: [],
  manifest: {
    id: "p",
    name: "P",
    configSchema: {
      type: "object",
      properties: { model: { type: "string", title: "Model" } },
    },
  },
  createdAt: 1,
  updatedAt: 1,
} as unknown as PluginRow

function boundTo(cogsetId: string, model: string): PluginConfigScopes {
  return {
    global: { config: { model: "global" }, editable: !mirrored },
    workspace: {
      projectId: `proj-${cogsetId}`,
      cogsetId,
      cogsetName: cogsetId.toUpperCase(),
      config: { model },
      inherited: false,
      member: true,
      applied: false,
      editable: !mirrored,
    },
    secretFields: [],
    secretStorage: "keychain",
    environmentReferences: false,
  }
}

const form = (row = plugin) => (
  <PluginConfigFormBody pluginId="p" plugin={row} onClose={() => undefined} />
)
const model = () => screen.getByRole("textbox", { name: "Model" })
const saveButton = () => screen.getByTestId("plugin-config-save")

beforeEach(() => {
  jest.clearAllMocks()
  mirrored = false
})

it("keeps an edit with the cogset it was made for when the workspace changes", async () => {
  scopes = boundTo("a", "a-saved")
  const view = render(form())
  fireEvent.click(screen.getByTestId("plugin-config-scope-workspace"))
  fireEvent.change(model(), { target: { value: "a-edit" } })

  scopes = boundTo("b", "b-saved")
  view.rerender(form())
  expect(model()).toHaveValue("b-saved")
  expect(screen.queryByTestId("plugin-config-save")).toBeNull()

  fireEvent.change(model(), { target: { value: "b-edit" } })
  save.mockImplementation(async () => (scopes = boundTo("b", "b-edit")))
  await act(async () => fireEvent.click(saveButton()))
  expect(save).toHaveBeenCalledWith({ scope: "workspace", cogsetId: "b" }, { model: "b-edit" })

  scopes = boundTo("a", "a-saved")
  view.rerender(form())
  expect(model()).toHaveValue("a-edit")
  save.mockImplementation(async () => (scopes = boundTo("a", "a-edit")))
  await act(async () => fireEvent.click(saveButton()))
  expect(save).toHaveBeenLastCalledWith({ scope: "workspace", cogsetId: "a" }, { model: "a-edit" })
})

it("is done with a draft whose save landed after the workspace moved on", async () => {
  scopes = boundTo("a", "a-saved")
  const view = render(form())
  fireEvent.click(screen.getByTestId("plugin-config-scope-workspace"))
  fireEvent.change(model(), { target: { value: "a-edit" } })
  save.mockImplementation(async () => (scopes = boundTo("b", "b-saved")))
  await act(async () => fireEvent.click(saveButton()))
  view.rerender(form())
  expect(model()).toHaveValue("b-saved")

  scopes = boundTo("a", "a-edit")
  view.rerender(form())
  expect(model()).toHaveValue("a-edit")
  expect(screen.queryByTestId("plugin-config-save")).toBeNull()
})

it("shows global settings read-only on a device that mirrors a host", () => {
  mirrored = true
  scopes = boundTo("a", "a-saved")
  // Its own settings component could only fail to save here.
  render(
    form({
      ...plugin,
      manifest: { ...plugin.manifest, configComponent: { entry: "x.js", export: "X" } },
    } as PluginRow)
  )
  expect(model()).toHaveValue("global")
  expect(model()).toBeDisabled()
  expect(screen.getByTestId("plugin-config-scope-notice")).toHaveTextContent(
    "This device mirrors a host. The plugin runs with the host's settings, so change them on the host."
  )
})
