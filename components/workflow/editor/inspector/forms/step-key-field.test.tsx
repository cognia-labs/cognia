/**
 * @jest-environment jsdom
 *
 * What AI steps add to the key field. `http-auth-fields.test.tsx` covers saving,
 * replacing and reusing a key, and `browser-key-fields.test.tsx` browser steps.
 */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import enMessages from "@/i18n/messages/en.json"
import { createEditorStore, type EditorStore } from "@/lib/workflow/editor/store"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
  type WorkflowNodeData,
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
import { StepKeyField } from "./step-key-field"

beforeAll(() => {
  window.HTMLElement.prototype.scrollIntoView = jest.fn()
  window.HTMLElement.prototype.hasPointerCapture = jest.fn(() => false) as never
  window.HTMLElement.prototype.releasePointerCapture = jest.fn() as never
})

beforeEach(() => {
  mockKeys.clear()
  mockStore.mockClear()
})

const FOREIGN = "keyring:cognia-provider-secrets:main"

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

async function renderStep(
  kind: string,
  params: Record<string, unknown>,
  data: Partial<WorkflowNodeData> = {}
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
        type: kind,
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "n1", params, ...data },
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

describe("AI steps", () => {
  it.each(["ai.prompt", "ai.classify", "ai.extract"])(
    "%s saves a key for the site of its provider",
    async (kind) => {
      const { data } = await renderStep(kind, { provider: "anthropic", model: "m" })
      expect(screen.queryByTestId("step-key-entry")).toBeNull()
      await press("Save a key for this step")
      expect(screen.getByLabelText(/Allowed site/)).toHaveValue("https://api.anthropic.com")
      expect(screen.getByTestId("step-key-entry")).not.toHaveTextContent("provider's own site")
      type(/^Key/, "sk-1")
      await press("Save key")
      const [id, key] = mockStore.mock.calls[0]
      expect(key).toEqual({ value: "sk-1", origin: "https://api.anthropic.com" })
      expect(data().credentialRefs).toEqual({ apiKey: id })
      expect(JSON.stringify(data())).not.toContain("sk-1")
    }
  )

  it("follows the base URL of the step", async () => {
    await renderStep("ai.prompt", {
      provider: "openai",
      model: "m",
      baseURL: "https://gateway.example/v1",
    })
    await press("Save a key for this step")
    expect(screen.getByLabelText(/Allowed site/)).toHaveValue("https://gateway.example")
    // Whoever shared the workflow may have chosen that address.
    expect(screen.getByTestId("step-key-entry")).toHaveTextContent(
      "This step sends the key to https://gateway.example, not to the provider's own site https://api.openai.com."
    )
    await press("Cancel")
    expect(screen.queryByTestId("step-key-entry")).toBeNull()
  })

  it("offers a key for a hosted embedding, and none for a local one", async () => {
    await renderStep("ai.embed", { provider: "google", model: "m" })
    await press("Save a key for this step")
    expect(screen.getByLabelText(/Allowed site/)).toHaveValue(
      "https://generativelanguage.googleapis.com"
    )
  })

  it("has no saved key on an embedding that runs on this device", async () => {
    await renderStep("ai.embed", { provider: "transformersjs", model: "m" })
    expect(screen.queryByTestId("step-key-apiKey")).toBeNull()
  })

  it("says that the key typed into the workflow wins", async () => {
    await renderStep("ai.prompt", { provider: "openai", model: "m", apiKey: "sk-inline" })
    expect(screen.getByTestId("step-key-apiKey")).toHaveTextContent("The API key typed above wins")
  })

  it("explains a reference to a secret of another part of the app, and lets go of it", async () => {
    const { data } = await renderStep(
      "ai.prompt",
      { provider: "openai", model: "m" },
      { credentialRefs: { apiKey: FOREIGN } }
    )
    expect(screen.getByRole("status")).toHaveTextContent(
      `This step refers to ${FOREIGN}, which is not a key of this workflow.`
    )
    await press("Stop using this key")
    expect(data().credentialRefs).toBeUndefined()
    expect(screen.queryByRole("status")).toBeNull()
  })
})

it("shows nothing outside the editor, where there is no step to bind", () => {
  const { container } = render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <StepKeyField slot="apiKey" />
    </NextIntlClientProvider>
  )
  expect(container).toBeEmptyDOMElement()
})
