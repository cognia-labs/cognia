/** @jest-environment jsdom */

import { act, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import {
  requestProcessApproval,
  useProcessApprovalStore,
  type ProcessApprovalQuestion,
} from "@/lib/plugin/persistent-processes/approval"
import { ProcessApprovalDialog } from "./process-approval-dialog"

const question = (change: Partial<ProcessApprovalQuestion> = {}): ProcessApprovalQuestion => ({
  pluginId: "demo",
  declarationId: "api",
  label: "API server",
  command: 'serve --port=<http> "a b"',
  directory: "/work/app",
  scope: "workspace",
  ports: [
    { name: "http", number: 4000, fixed: false },
    { name: "admin", number: 9000, fixed: true },
    { name: "debug", fixed: false },
  ],
  passEnv: ["API_TOKEN"],
  exposure: "loopback",
  opensInput: false,
  remembers: true,
  onlyExposure: false,
  ...change,
})

const ask = async (change?: Partial<ProcessApprovalQuestion>) => {
  let answer!: Promise<boolean>
  await act(async () => {
    answer = requestProcessApproval(question(change))
  })
  return answer
}
/** Ask without waiting for the answer. */
const open = async (change?: Partial<ProcessApprovalQuestion>) => {
  const seen = jest.fn()
  await act(async () => {
    void requestProcessApproval(question(change)).then(seen)
  })
  return seen
}

afterEach(() => useProcessApprovalStore.setState({ queue: [] }))

describe("ProcessApprovalDialog", () => {
  it("declines at once where it is not mounted", async () => {
    await expect(ask()).resolves.toBe(false)
  })

  it("shows everything that is going to run", async () => {
    render(<ProcessApprovalDialog />)
    await open({ key: "device-1" })
    const dialog = screen.getByRole("alertdialog", { name: "Start API server?" })
    expect(dialog).toHaveAccessibleDescription(/keeps running until you stop it/)
    expect(within(dialog).getByTestId("process-approval-command")).toHaveTextContent(
      'serve --port=<http> "a b"'
    )
    for (const text of [
      "/work/app",
      "device-1",
      "http: 4000, or another one if it is taken",
      "admin: 9000",
      "debug: assigned by Cognia",
      "API_TOKEN",
    ]) {
      expect(within(dialog).getByText(text)).toBeInTheDocument()
    }
    expect(within(dialog).getByText(/in this workspace/)).toBeInTheDocument()
    expect(within(dialog).queryByTestId("process-approval-network")).not.toBeInTheDocument()
    expect(within(dialog).queryByTestId("process-approval-input")).not.toBeInTheDocument()
    // Return must not start a program that nobody has read about.
    expect(within(dialog).getByRole("button", { name: "Don't start" })).toHaveFocus()
  })

  it("says that the plugin will send the program input that nobody sees", async () => {
    render(<ProcessApprovalDialog />)
    await open({ opensInput: true })
    expect(screen.getByTestId("process-approval-input")).toHaveTextContent(
      /sends this program input/
    )
  })

  it("answers with what the user chose, one question after the other", async () => {
    const user = userEvent.setup()
    render(<ProcessApprovalDialog />)
    const first = await open()
    const second = await open({ label: "Worker" })
    expect(screen.getByText("1 more")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Start" }))
    expect(first).toHaveBeenCalledWith(true)
    expect(screen.getByRole("alertdialog", { name: "Start Worker?" })).toBeInTheDocument()
    await user.keyboard("{Escape}")
    expect(second).toHaveBeenCalledWith(false)
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("says apart from the rest that the network can reach it", async () => {
    render(<ProcessApprovalDialog />)
    await open({ exposure: "network", onlyExposure: true, remembers: false, scope: "app" })
    expect(screen.getByTestId("process-approval-network")).toHaveTextContent(
      /Other devices on your network.*You agreed to this process before/
    )
    expect(
      screen.getByRole("button", { name: "Start and allow network access" })
    ).toBeInTheDocument()
    expect(screen.queryByText(/remembers your answer/)).not.toBeInTheDocument()
  })

  it("declines what is open when it goes", async () => {
    const { unmount } = render(<ProcessApprovalDialog />)
    const seen = await open()
    await act(async () => unmount())
    expect(seen).toHaveBeenCalledWith(false)
  })
})
