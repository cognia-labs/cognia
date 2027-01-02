/** @jest-environment jsdom */
import { useState } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { OpenApiDirectoryEntry } from "@/types/modules/ports/openapi-directory"
import { OpenApiReadConfig, OpenApiWriteConfig } from "./openapi-form"

const mockDirectory: { current: unknown } = { current: undefined }
jest.mock("@/hooks/modules/use-port", () => ({ usePort: () => mockDirectory.current }))

const APIS: OpenApiDirectoryEntry[] = [
  {
    connectionId: "c1",
    label: "Tickets",
    operations: [
      {
        operationId: "getTicket",
        label: "Show a ticket",
        method: "GET",
        path: "/tickets/{id}",
        risk: "read",
        allowed: true,
        arguments: { path: ["id"], query: ["full"] },
      },
      {
        operationId: "createTicket",
        label: "Open a ticket",
        method: "POST",
        path: "/tickets",
        risk: "write",
        allowed: false,
        arguments: { body: [] },
      },
    ],
  },
  { connectionId: "c2", label: "Billing", operations: [] },
]

const onChange = jest.fn()

function Harness({
  Form,
  initial,
}: {
  Form: typeof OpenApiReadConfig
  initial: Record<string, unknown>
}) {
  const [params, setParams] = useState(initial)
  return (
    <Form
      params={params}
      onChange={(next) => {
        onChange(next)
        setParams(next)
      }}
    />
  )
}

beforeAll(() => {
  window.HTMLElement.prototype.scrollIntoView = jest.fn()
  window.HTMLElement.prototype.hasPointerCapture = jest.fn(() => false) as never
  window.HTMLElement.prototype.releasePointerCapture = jest.fn()
})
beforeEach(() => {
  onChange.mockClear()
  mockDirectory.current = { list: () => APIS, subscribe: () => () => {} }
})

const options = async (id: string) => {
  const user = userEvent.setup()
  await user.click(document.getElementById(id)!)
  return screen.getAllByRole("option").map((option) => option.textContent)
}

describe("imported API step form", () => {
  it("offers a read step the operations that read, and a change step the rest", async () => {
    const { unmount } = render(
      <Harness Form={OpenApiReadConfig} initial={{ connectionId: "c1" }} />
    )
    expect(await options("oa-operation")).toEqual(["Show a ticket"])
    unmount()
    render(<Harness Form={OpenApiWriteConfig} initial={{ connectionId: "c1" }} />)
    expect(await options("oa-operation")).toEqual(["Open a ticket"])
  })

  it("says which input the operation takes, and that a change is not allowed yet", () => {
    const { container, rerender } = render(
      <OpenApiReadConfig
        params={{ connectionId: "c1", operationId: "getTicket" }}
        onChange={onChange}
      />
    )
    expect(container.querySelector('[data-field="args"]')).toHaveTextContent(
      "path (id), query (full)"
    )
    expect(container.querySelector('[data-field="operationId"]')).not.toHaveTextContent(
      "Settings → External services"
    )
    rerender(
      <OpenApiWriteConfig
        params={{ connectionId: "c1", operationId: "createTicket" }}
        onChange={onChange}
      />
    )
    expect(container.querySelector('[data-field="operationId"]')).toHaveTextContent(
      "Settings → External services"
    )
  })

  it("drops an operation the next API does not have", async () => {
    render(
      <Harness
        Form={OpenApiReadConfig}
        initial={{ connectionId: "c1", operationId: "getTicket" }}
      />
    )
    await options("oa-api")
    await userEvent.setup().click(screen.getByRole("option", { name: "Billing" }))
    expect(onChange).toHaveBeenLastCalledWith({ connectionId: "c2", operationId: "" })
  })

  it("stores input as an object, and as typed while it is not JSON", () => {
    render(<Harness Form={OpenApiReadConfig} initial={{ connectionId: "c1" }} />)
    const input = document.getElementById("oa-args") as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '{"path": {"id": "7"}}' } })
    expect(onChange).toHaveBeenLastCalledWith({
      connectionId: "c1",
      args: { path: { id: "7" } },
    })
    // What was typed stays, also where it is formatted differently from the value.
    expect(input.value).toBe('{"path": {"id": "7"}}')
    fireEvent.change(input, { target: { value: '{"path": {"id": {{ $json.id }}}}' } })
    expect(onChange).toHaveBeenLastCalledWith({
      connectionId: "c1",
      args: '{"path": {"id": {{ $json.id }}}}',
    })
  })

  it("still shows the ids when nothing lists the APIs", () => {
    mockDirectory.current = null
    render(
      <OpenApiReadConfig
        params={{ connectionId: "c1", operationId: "getTicket" }}
        onChange={onChange}
      />
    )
    expect(document.getElementById("oa-api")).toHaveValue("c1")
    expect(document.getElementById("oa-operation")).toHaveValue("getTicket")
  })
})
