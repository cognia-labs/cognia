import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const mockChoose = jest.fn()
jest.mock("@/lib/chat/session-environment-choice", () => ({
  chooseSessionEnvironment: (...args: unknown[]) => mockChoose(...args),
}))
jest.mock("@/hooks/workspace/use-project-environments", () => ({
  useProjectEnvironments: () => ({
    status: "ready",
    defaultEnvironmentId: null,
    environments: [{ id: "tools", name: "Tools", isEnabled: true }],
  }),
}))

import { SessionEnvironmentChoice } from "./session-environment-choice"

const pickTools = async () => {
  render(<SessionEnvironmentChoice session={{ id: "s" }} projectId="app" />)
  await userEvent.click(screen.getByRole("combobox"))
  await userEvent.click(await screen.findByRole("option", { name: "Tools" }))
}

beforeEach(() => mockChoose.mockReset())

it("cannot be changed again while a choice is being saved", async () => {
  let saved = () => {}
  mockChoose.mockReturnValue(new Promise<void>((resolve) => (saved = resolve)))
  await pickTools()
  expect(mockChoose).toHaveBeenCalledWith("s", { kind: "environment", environmentId: "tools" })
  expect(screen.getByRole("combobox")).toBeDisabled()
  saved()
  await waitFor(() => expect(screen.getByRole("combobox")).toBeEnabled())
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
})

it.each([
  ["host_state_environment_unavailable", /The Host no longer has this environment/],
  ["offline", /The choice was not saved: offline/],
])("says why it was not saved (%s)", async (code, shown) => {
  mockChoose.mockRejectedValue(new Error(code))
  await pickTools()
  expect(await screen.findByRole("alert")).toHaveTextContent(shown)
})
