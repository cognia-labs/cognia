import { fireEvent, render, screen } from "@testing-library/react"

let stopped: { key: string; name: string }[] | undefined = []
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => stopped }))
jest.mock("@/lib/db/pet", () => ({ getPetState: jest.fn() }))
const restoreDeliverySource = jest.fn(async (_key: string) => {})
jest.mock("@/lib/pet/delivery/live", () => ({
  restoreDeliverySource: (key: string) => restoreDeliverySource(key),
}))

import { PetDeliveriesPane } from "./pet-deliveries-pane"

describe("PetDeliveriesPane", () => {
  it("says when nothing is stopped", () => {
    render(<PetDeliveriesPane />)
    expect(screen.getByText("Nothing is stopped.")).toBeInTheDocument()
  })

  it("lists a stopped source with its kind and lets it back", () => {
    stopped = [
      { key: "workflow:w1", name: "Nightly" },
      { key: "later:x", name: "Later" },
    ]
    render(<PetDeliveriesPane />)
    expect(screen.getByText("Workflow")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Let Nightly back" }))
    expect(restoreDeliverySource).toHaveBeenCalledWith("workflow:w1")
  })
})
