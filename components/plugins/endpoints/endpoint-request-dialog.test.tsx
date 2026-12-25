import { act, render, screen } from "@testing-library/react"

let mockAdd: { onAdded: (added: object) => void; onClose: () => void; pluginId: string }
let mockSignIn: { onClose: (signedIn: boolean) => void }
jest.mock("./add-endpoint-dialog", () => ({
  AddEndpointDialog: (props: typeof mockAdd) => {
    mockAdd = props
    return <div data-testid="add">{props.pluginId}</div>
  },
}))
jest.mock("./endpoint-sign-in-dialog", () => ({
  EndpointSignInDialog: (props: typeof mockSignIn) => {
    mockSignIn = props
    return <div data-testid="sign-in" />
  },
}))

import { canRequestEndpoint, requestEndpoint } from "@/lib/plugin/endpoints/request"

import { EndpointRequestDialog } from "./endpoint-request-dialog"

it("answers a plugin with what the person added, one question at a time", async () => {
  const { unmount } = render(<EndpointRequestDialog />)
  expect(canRequestEndpoint()).toBe(true)
  let first!: Promise<string | null>
  let second!: Promise<string | null>
  await act(async () => {
    first = requestEndpoint("one", "tool")
    second = requestEndpoint("two", "tool")
  })
  expect(screen.getByTestId("add")).toHaveTextContent("one")
  act(() => mockAdd.onAdded({ endpointId: "e1", kind: "http" }))
  await expect(first).resolves.toBe("e1")
  expect(screen.getByTestId("add")).toHaveTextContent("two")
  act(() => mockAdd.onClose())
  await expect(second).resolves.toBeNull()
  expect(screen.queryByTestId("add")).not.toBeInTheDocument()
  unmount()
  expect(canRequestEndpoint()).toBe(false)
})

it("goes on to the sign-in for an MCP service, which may be left for later", async () => {
  render(<EndpointRequestDialog />)
  let answer!: Promise<string | null>
  await act(async () => {
    answer = requestEndpoint("demo", "tool")
  })
  act(() => mockAdd.onAdded({ endpointId: "e2", kind: "mcp" }))
  expect(screen.getByTestId("sign-in")).toBeInTheDocument()
  act(() => mockSignIn.onClose(false))
  await expect(answer).resolves.toBe("e2")
})
