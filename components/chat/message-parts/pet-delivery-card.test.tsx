import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const port = {
  openSource: jest.fn(async () => {}),
  stopSource: jest.fn(async () => {}),
}
let provided: unknown = port
jest.mock("@/lib/modules/ports", () => ({ loadPort: async () => provided }))
const toast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  get toast() {
    return toast
  },
}))

import { PetDeliveryCard } from "./pet-delivery-card"

const source = { kind: "plugin", id: "news", name: "News" } as const
const pick = async (name: string) => {
  await userEvent.click(screen.getByRole("button", { name: "More for this message" }))
  fireEvent.click(await screen.findByRole("menuitem", { name }))
}

beforeEach(() => {
  provided = port
  jest.clearAllMocks()
})

describe("PetDeliveryCard", () => {
  it("shows the message word for word under its source", () => {
    render(
      <PetDeliveryCard
        delivery={{
          source,
          title: "Today",
          text: "**not bold** <img src=x>",
          link: "https://e.org/a",
          truncated: true,
        }}
      />
    )
    expect(screen.getByText("From the plugin News")).toBeInTheDocument()
    expect(screen.getByText("**not bold** <img src=x>")).toBeInTheDocument()
    expect(document.querySelector("img")).toBeNull()
    expect(screen.getByRole("link")).toHaveAttribute("href", "https://e.org/a")
    expect(screen.getByText("The rest was cut off.")).toBeInTheDocument()
  })

  it("goes to its source and stops it", async () => {
    render(<PetDeliveryCard delivery={{ source, text: "x" }} />)
    expect(screen.queryByRole("link")).toBeNull()
    await pick("Go to News")
    await waitFor(() => expect(port.openSource).toHaveBeenCalledWith(source))
    await pick("Stop messages from News")
    await waitFor(() => expect(port.stopSource).toHaveBeenCalledWith(source))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
  })

  it("says so when there is no pet to ask", async () => {
    provided = null
    render(<PetDeliveryCard delivery={{ source, text: "x" }} />)
    await pick("Stop messages from News")
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(toast.success).not.toHaveBeenCalled()
  })
})
