/**
 * @jest-environment jsdom
 *
 * The keys of browser steps. `http-auth-fields.test.tsx` covers the field itself.
 */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import enMessages from "@/i18n/messages/en.json"
import { saveRecording } from "@/lib/db/browser-recordings"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createEditorStore, type EditorStore } from "@/lib/workflow/editor/store"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
} from "@cognia/plugin-contract/types/workflow/visual"

const mockKeys = new Map<string, { value: string; origin: string }>()
const mockStore = jest.fn(async (id: string, key: { value: string; origin: string }) => {
  mockKeys.set(id, key)
})
jest.mock("@/lib/workflow/credentials/credential-gateway", () => ({
  storeWorkflowCredential: (id: string, key: { value: string; origin: string }) =>
    mockStore(id, key),
  workflowCredentialStatus: async (ids: string[]) =>
    ids.flatMap((id) => {
      const key = mockKeys.get(id)
      return key ? [{ id, origin: key.origin }] : []
    }),
  onWorkflowCredentialChange: () => () => {},
}))

import { nodeCatalogEntry } from "@/lib/workflow/nodes/catalog"
import { NodeConfigForm, type NodeConfigFormProps } from "../node-config-registry"
import { InspectorExpressionProvider } from "./shared/inspector-context"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

beforeAll(() => {
  window.HTMLElement.prototype.scrollIntoView = jest.fn()
  window.HTMLElement.prototype.hasPointerCapture = jest.fn(() => false) as never
  window.HTMLElement.prototype.releasePointerCapture = jest.fn() as never
})

beforeEach(() => {
  mockKeys.clear()
  mockStore.mockClear()
})

function Form({ store, entry }: { store: EditorStore; entry: NodeConfigFormProps["entry"] }) {
  const params = store((state) => state.nodes[0].data.params) as Record<string, unknown>
  return (
    <NodeConfigForm
      entry={entry}
      params={params}
      onChange={(next) => store.getState().updateNodeData("n1", { params: next })}
    />
  )
}

async function renderStep(kind: string, params: Record<string, unknown>) {
  const store = createEditorStore({
    id: "wf",
    schemaVersion: 2,
    name: "t",
    createdAt: 0,
    updatedAt: 0,
    nodes: [
      {
        id: "n1",
        type: kind,
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "n1", params },
      },
    ],
    edges: [],
    settings: DEFAULT_WORKFLOW_SETTINGS,
  } as unknown as VisualWorkflow)
  const entry = nodeCatalogEntry(kind as never)
  await act(async () => {
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <InspectorExpressionProvider store={store} currentNodeId="n1">
          <Form store={store} entry={entry} />
        </InspectorExpressionProvider>
      </NextIntlClientProvider>
    )
  })
  return { store, data: () => store.getState().nodes[0].data }
}

const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }))
  })
}
const type = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label, { selector: "input" }), { target: { value } })

describe("browser key fields", () => {
  it("asks for each key a form names, and keeps it exactly as typed", async () => {
    const { data } = await renderStep("action.browser.fillForm", {
      fields: [
        { ref: "e1", value: "me" },
        { ref: "e2", credentialRef: "password" },
      ],
    })
    expect(screen.getByRole("group", { name: "Key: password" })).toBeInTheDocument()
    expect(screen.getByLabelText(/Allowed site/)).toHaveValue("")
    type(/^Key/, " 密码 1 ")
    type(/Allowed site/, "https://shop.example/login")
    await press("Save key")
    const [id, key] = mockStore.mock.calls[0]
    expect(key).toEqual({ value: " 密码 1 ", origin: "https://shop.example" })
    expect(data().credentialRefs).toEqual({ password: id })
  })

  it("asks for the secret fields of the recording it replays", async () => {
    await saveRecording({
      id: "rec1",
      name: "Login",
      baseUrl: "http://localhost:3000/",
      steps: [
        {
          act: "fill",
          at: 1,
          target: { selector: "#u", name: "User", role: "textbox", domPath: "input" },
          value: "me",
        },
        {
          act: "fill",
          at: 2,
          target: { selector: "#p", name: "Password", role: "textbox", domPath: "input" },
          value: "",
          secret: true,
        },
      ],
      createdAt: 1,
      updatedAt: 1,
    })
    await renderStep("action.browser.replayFlow", { recordingId: "rec1" })
    expect(await screen.findByRole("group", { name: "Key: PASSWORD" })).toBeInTheDocument()
    // The field first asks whether a key is saved.
    expect(await screen.findByLabelText(/Allowed site/)).toHaveValue("http://localhost:3000")
    expect(screen.getAllByRole("group", { name: /^Key:/ })).toHaveLength(1)
  })

  it.each([{}, { recordingId: "gone" }])(
    "asks for nothing without a recording: %p",
    async (params) => {
      await renderStep("action.browser.replayFlow", params)
      expect(screen.queryByRole("group", { name: /^Key:/ })).toBeNull()
    }
  )
})
