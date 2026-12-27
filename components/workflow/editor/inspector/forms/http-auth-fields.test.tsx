/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import enMessages from "@/i18n/messages/en.json"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import { createEditorStore, type EditorStore } from "@/lib/workflow/editor/store"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
  type WorkflowNodeData,
} from "@cognia/plugin-contract/types/workflow/visual"

const mockKeys = new Map<string, { value: string; origin: string }>()
const mockListeners = new Set<() => void>()
const mockStore = jest.fn<Promise<void>, [string, { value: string; origin: string }]>()
let mockOffline = false

jest.mock("@/lib/workflow/credentials/credential-gateway", () => ({
  storeWorkflowCredential: (id: string, key: { value: string; origin: string }) =>
    mockStore(id, key),
  workflowCredentialStatus: async (ids: string[]) => {
    if (mockOffline) throw new Error("offline")
    return ids.flatMap((id) => {
      const key = mockKeys.get(id)
      return key ? [{ id, origin: key.origin }] : []
    })
  },
  onWorkflowCredentialChange: (listener: () => void) => {
    mockListeners.add(listener)
    return () => mockListeners.delete(listener)
  },
}))

import { HttpRequestConfig } from "./flow-data-forms"
import { InspectorExpressionProvider } from "./shared/inspector-context"

beforeAll(() => {
  window.HTMLElement.prototype.scrollIntoView = jest.fn()
  window.HTMLElement.prototype.hasPointerCapture = jest.fn(() => false) as never
  window.HTMLElement.prototype.releasePointerCapture = jest.fn() as never
})

beforeEach(() => {
  mockKeys.clear()
  mockListeners.clear()
  mockOffline = false
  mockStore.mockReset().mockImplementation(async (id, key) => {
    mockKeys.set(id, key)
    mockListeners.forEach((listener) => listener())
  })
})

const ID = "wfcred_aaaaaaaaaaaaaaaaaaaaa"
const URL_A = "https://api.example.com/v1/items"
const ORIGIN_A = "https://api.example.com"

function Harness({ store }: { store: EditorStore }) {
  const params = store((state) => state.nodes[0].data.params) as Record<string, unknown>
  return (
    <InspectorExpressionProvider store={store} currentNodeId="n1">
      <HttpRequestConfig
        params={params}
        onChange={(next) => store.getState().updateNodeData("n1", { params: next })}
      />
    </InspectorExpressionProvider>
  )
}

function renderStep(
  params: Record<string, unknown>,
  data: Partial<WorkflowNodeData> = {},
  credentials?: VisualWorkflow["credentials"]
) {
  const store = createEditorStore({
    id: "wf",
    schemaVersion: 2,
    name: "t",
    createdAt: 0,
    updatedAt: 0,
    nodes: [
      {
        id: "n1",
        type: "io.http",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "n1", params, ...data },
      },
    ],
    edges: [],
    settings: DEFAULT_WORKFLOW_SETTINGS,
    ...(credentials ? { credentials } : {}),
  } as VisualWorkflow)
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <Harness store={store} />
    </NextIntlClientProvider>
  )
  const data1 = () => store.getState().nodes[0].data
  return { store, data: data1, workflow: () => store.getState().baseWorkflow }
}

function choose(label: string, option: string) {
  fireEvent.click(screen.getByRole("combobox", { name: label }))
  fireEvent.click(screen.getByRole("option", { name: option }))
}

const type = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })

const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }))
  })
}

it("saves a key for the step's site, and leaves only a reference in the workflow", async () => {
  const { data, workflow } = renderStep({ url: URL_A })
  choose("Authentication", "Bearer token")
  expect(data().params).toEqual({ url: URL_A, auth: { type: "bearer" } })
  await screen.findByTestId("step-key-entry")
  expect(screen.getByLabelText(/^Key/)).toHaveAttribute("type", "password")
  expect(screen.getByLabelText(/Allowed site/)).toHaveValue(ORIGIN_A)
  type(/^Key/, " sk-secret-1 ")
  await press("Save key")

  const [id, key] = mockStore.mock.calls[0]
  expect(key).toEqual({ value: "sk-secret-1", origin: ORIGIN_A })
  expect(data().credentialRefs).toEqual({ auth: id })
  expect(workflow().credentials).toEqual({ [id]: { id, name: "api.example.com", kind: "http" } })
  expect(JSON.stringify([data(), workflow()])).not.toContain("sk-secret-1")
  expect(await screen.findByTestId("step-key-saved")).toHaveTextContent(ORIGIN_A)
  expect(screen.queryByLabelText(/^Key/)).toBeNull()
})

it("stores a username with its password, and refuses a username that would break it", async () => {
  renderStep({ url: URL_A, auth: { type: "basic" } })
  await screen.findByTestId("step-key-entry")
  type(/^Username/, "a:b")
  type(/^Password/, " p:w ")
  await press("Save key")
  expect(screen.getByRole("alert")).toHaveTextContent("without a colon")
  type(/^Username/, "ada")
  await press("Save key")
  expect(mockStore).toHaveBeenCalledWith(expect.any(String), {
    value: "ada: p:w ",
    origin: ORIGIN_A,
  })
})

it("refuses a key that a header cannot carry", async () => {
  renderStep({ url: URL_A, auth: { type: "bearer" } })
  await screen.findByTestId("step-key-entry")
  type(/^Key/, "sk-密钥")
  await press("Save key")
  expect(screen.getByRole("alert")).toHaveTextContent("Enter the key on one line")
  expect(mockStore).not.toHaveBeenCalled()
})

it("asks for the site when an expression decides the address", async () => {
  renderStep({ url: "https://{{ $vars.host }}/v1", auth: { type: "bearer" } })
  await screen.findByTestId("step-key-entry")
  expect(screen.getByLabelText(/Allowed site/)).toHaveValue("")
  type(/^Key/, "sk-1")
  await press("Save key")
  expect(screen.getByRole("alert")).toHaveTextContent("Enter the site")
  expect(mockStore).not.toHaveBeenCalled()
  type(/Allowed site/, "https://api.example.com/docs?page=1")
  await press("Save key")
  expect(mockStore.mock.calls[0][1].origin).toBe(ORIGIN_A)
})

it("requires the header name of an API key header", async () => {
  const { data } = renderStep({ url: URL_A })
  choose("Authentication", "API key in a header")
  type(/^Header name/, "X-API-Key")
  expect(data().params).toEqual({ url: URL_A, auth: { type: "header", header: "X-API-Key" } })
  type(/^Header name/, "")
  expect(data().params).toEqual({ url: URL_A, auth: { type: "header" } })
  await screen.findByTestId("step-key-entry")
})

it("says when the machine that runs the workflow has no key, and fills the same reference", async () => {
  const { data } = renderStep(
    { url: URL_A, auth: { type: "bearer" } },
    { credentialRefs: { auth: ID } }
  )
  expect(await screen.findByText(/No key is saved on the machine/)).toBeInTheDocument()
  type(/^Key/, "sk-1")
  await press("Save key")
  expect(mockStore.mock.calls[0][0]).toBe(ID)
  expect(data().credentialRefs).toEqual({ auth: ID })
})

it("warns when the step calls another site than the key belongs to", async () => {
  mockKeys.set(ID, { value: "sk-1", origin: "https://other.example" })
  renderStep({ url: URL_A, auth: { type: "bearer" } }, { credentialRefs: { auth: ID } })
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This step goes to https://api.example.com, but the key may only be sent to https://other.example."
  )
  await press("Replace key")
  expect(screen.getByLabelText(/Allowed site/)).toHaveValue(ORIGIN_A)
})

it("replaces a key in place, but gives a key for another site its own reference", async () => {
  mockKeys.set(ID, { value: "sk-1", origin: ORIGIN_A })
  const { data } = renderStep(
    { url: URL_A, auth: { type: "bearer" } },
    { credentialRefs: { auth: ID } }
  )
  await screen.findByTestId("step-key-saved")
  await press("Replace key")
  type(/^Key/, "sk-2")
  await press("Save key")
  expect(mockStore.mock.calls[0]).toEqual([ID, { value: "sk-2", origin: ORIGIN_A }])

  await screen.findByTestId("step-key-saved")
  await press("Replace key")
  type(/^Key/, "sk-3")
  type(/Allowed site/, "https://other.example")
  await press("Save key")
  expect(mockStore.mock.calls[1][0]).not.toBe(ID)
  expect(mockKeys.get(ID)).toEqual({ value: "sk-2", origin: ORIGIN_A })
  expect(data().credentialRefs?.auth).toBe(mockStore.mock.calls[1][0])
})

it("stops using a key without deleting it, and offers it again to the same kind of step", async () => {
  mockKeys.set(ID, { value: "sk-1", origin: ORIGIN_A })
  const { data } = renderStep(
    { url: URL_A, auth: { type: "bearer" } },
    { credentialRefs: { auth: ID, other: "keyring:ns:key" } },
    {
      [ID]: { id: ID, name: "api.example.com", kind: "http" },
      "keyring:ns:key": { id: "keyring:ns:key", name: "Unrelated" },
    }
  )
  await screen.findByTestId("step-key-saved")
  await press("Stop using this key")
  expect(data().credentialRefs).toEqual({ other: "keyring:ns:key" })
  expect(mockKeys.has(ID)).toBe(true)

  fireEvent.click(await screen.findByRole("combobox", { name: "Use a key saved in this workflow" }))
  expect(screen.queryByRole("option", { name: "Unrelated" })).toBeNull()
  fireEvent.click(screen.getByRole("option", { name: "api.example.com" }))
  expect(data().credentialRefs).toEqual({ other: "keyring:ns:key", auth: ID })
  await screen.findByTestId("step-key-saved")

  choose("Authentication", "Username and password")
  expect(data().credentialRefs).toEqual({ other: "keyring:ns:key" })
  await screen.findByTestId("step-key-entry")
  expect(screen.queryByRole("combobox", { name: "Use a key saved in this workflow" })).toBeNull()
})

it("keeps what was typed while the Host waits for a person", async () => {
  mockStore.mockRejectedValueOnce(new HostConsentRequiredError("wait", "AB12"))
  const { data } = renderStep({ url: URL_A, auth: { type: "bearer" } })
  await screen.findByTestId("step-key-entry")
  type(/^Key/, "sk-1")
  await press("Save key")
  expect(screen.getByRole("alert")).toHaveTextContent("AB12")
  expect(screen.getByLabelText(/^Key/)).toHaveValue("sk-1")
  expect(data().credentialRefs).toBeUndefined()
  mockStore.mockRejectedValueOnce(new Error("disk full"))
  await press("Save key")
  expect(screen.getByRole("alert")).toHaveTextContent("The key was not saved: disk full")
})

it("does not claim a key is missing when the Host did not answer", async () => {
  mockOffline = true
  mockKeys.set(ID, { value: "sk-1", origin: ORIGIN_A })
  renderStep({ url: URL_A, auth: { type: "bearer" } }, { credentialRefs: { auth: ID } })
  expect(await screen.findByText("Could not check whether a key is saved.")).toBeInTheDocument()
  expect(screen.queryByLabelText(/^Key/)).toBeNull()
  mockOffline = false
  await press("Try again")
  await waitFor(() => expect(screen.getByTestId("step-key-saved")).toBeInTheDocument())
})

it("edits extra headers as JSON", () => {
  const { data } = renderStep({ url: URL_A, headers: { Accept: "text/plain" } })
  const headers = screen.getByLabelText(/Headers JSON/)
  expect(headers).toHaveValue(JSON.stringify({ Accept: "text/plain" }, null, 2))
  fireEvent.change(headers, { target: { value: '{"Accept":"application/json"}' } })
  expect(data().params).toMatchObject({ headers: { Accept: "application/json" } })
})
