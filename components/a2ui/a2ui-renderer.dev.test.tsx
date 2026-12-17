import { render, screen } from "@testing-library/react"
import { A2UIRenderer } from "./a2ui-renderer.dev"

const mockImported = jest.fn()
jest.mock("./a2ui-renderer", () => {
  mockImported()
  return {
    A2UIRenderer: ({ component }: { component: { id: string } }) => <p>{component.id}</p>,
  }
})

it("loads the catalog on first use and passes later component updates through", async () => {
  expect(mockImported).not.toHaveBeenCalled()
  const { rerender } = render(<A2UIRenderer component={{ id: "first", component: "Text" }} />)
  expect(await screen.findByText("first")).toBeVisible()
  rerender(<A2UIRenderer component={{ id: "next", component: "Text" }} />)
  expect(screen.getByText("next")).toBeVisible()
  expect(mockImported).toHaveBeenCalledTimes(1)
})
