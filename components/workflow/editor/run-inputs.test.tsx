/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import messages from "@/i18n/messages/en.json"
import { createEditorStore } from "@/lib/workflow/editor/store"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { useRunInputs, type AskRunInputs } from "./run-inputs"

function storeWith(inputSchema?: Record<string, unknown>) {
  return createEditorStore({
    id: "wf",
    schemaVersion: 2,
    name: "wf",
    createdAt: 1,
    updatedAt: 1,
    nodes: [
      {
        id: "start",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Start", params: inputSchema ? { inputSchema } : {} },
      },
    ],
    edges: [],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
  } as VisualWorkflow)
}

/** Mounts the hook the way an editor does and hands back its `ask`. */
function mount(store: ReturnType<typeof storeWith>): AskRunInputs {
  let ask!: AskRunInputs
  function Editor() {
    const inputs = useRunInputs(store)
    ask = inputs.ask
    return inputs.dialog
  }
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <Editor />
    </NextIntlClientProvider>
  )
  return (scope) => ask(scope)
}

function request(ask: AskRunInputs, scope: "full" | "partial" = "full") {
  let answer!: ReturnType<AskRunInputs>
  act(() => {
    answer = ask(scope)
  })
  return answer
}

const schema = {
  type: "object",
  required: ["query"],
  properties: {
    query: { type: "string", title: "Query" },
    language: { type: "string", default: "en" },
    limit: { type: "integer", minimum: 1 },
    deep: { type: "boolean" },
  },
}

const run = () => screen.getByTestId("workflow-run-inputs-submit")
const query = () => screen.getByLabelText(/Query/)

describe("useRunInputs", () => {
  it("does not ask when the trigger declares no inputs", async () => {
    for (const declared of [undefined, { type: "object", properties: {} }]) {
      await expect(request(mount(storeWith(declared)))).resolves.toEqual({})
    }
    expect(screen.queryByTestId("workflow-run-inputs")).toBeNull()
  })

  it("runs with what the form shows, once every required input is filled", async () => {
    const answer = request(mount(storeWith(schema)))
    expect(run()).toBeDisabled()
    fireEvent.change(query(), { target: { value: "V" } })
    fireEvent.change(screen.getByLabelText("Language"), { target: { value: "" } })
    expect(run()).toBeEnabled()
    fireEvent.click(run())
    // `language` was cleared, so it is left out.
    await expect(answer).resolves.toEqual({ query: "V", limit: 1, deep: false })
    await waitFor(() => expect(screen.queryByTestId("workflow-run-inputs")).toBeNull())
  })

  it("starts nothing when the form is closed", async () => {
    const answer = request(mount(storeWith(schema)))
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await expect(answer).resolves.toBeUndefined()
    expect(screen.queryByTestId("workflow-run-inputs")).toBeNull()
  })

  it("offers the last values again and reuses them for part of the graph", async () => {
    const store = storeWith(schema)
    const ask = mount(store)
    const first = request(ask, "partial")
    fireEvent.change(query(), { target: { value: "V" } })
    fireEvent.click(run())
    const entered = await first

    await expect(request(ask, "partial")).resolves.toEqual(entered)
    expect(screen.queryByTestId("workflow-run-inputs")).toBeNull()

    void request(ask, "full")
    expect(query()).toHaveValue("V")
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

    // An input added since then has no value yet.
    const inputSchema = {
      ...schema,
      required: ["query", "topic"],
      properties: { ...schema.properties, topic: { type: "string" } },
    }
    act(() => store.getState().updateNodeData("start", { params: { inputSchema } }))
    void request(ask, "partial")
    expect(query()).toHaveValue("V")
    expect(run()).toBeDisabled()
  })
})
