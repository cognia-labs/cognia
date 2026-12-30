import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import enMessages from "@/i18n/messages/en.json"
import {
  __resetHostApprovalForTests,
  askForHostApproval,
} from "@/lib/plugin/lifecycle/host-approval-prompt"

import { PluginHostApprovalDialog } from "./plugin-host-approval-dialog"

const renderDialog = () =>
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <PluginHostApprovalDialog />
    </NextIntlClientProvider>
  )
const ask = async (code: string | null) => {
  let answer!: Promise<string>
  await act(async () => {
    answer = askForHostApproval({ code })
  })
  return { answer }
}

afterEach(() => act(() => __resetHostApprovalForTests()))

it("presents each approval once even if two route dialogs overlap", async () => {
  const first = renderDialog()
  renderDialog()
  const { answer } = await ask("P984")
  expect(screen.getAllByText("P984")).toHaveLength(1)
  first.unmount()
  expect(screen.getByRole("dialog")).toHaveTextContent("P984")
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
  await expect(answer).resolves.toBe("cancel")
})

it("never applies a stale click to the next queued question", async () => {
  renderDialog()
  const controller = new AbortController()
  let first!: ReturnType<typeof askForHostApproval>
  act(() => {
    first = askForHostApproval({ code: "A123" }, controller.signal)
  })
  const { answer } = await ask("B456")
  const button = screen.getByRole("button", { name: "I approved it, continue" })
  act(() => {
    controller.abort()
    fireEvent.click(button)
  })
  await expect(first).resolves.toBe("cancel")
  expect(screen.getByRole("dialog")).toHaveTextContent("B456")
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
  await expect(answer).resolves.toBe("cancel")
})

it("shows nothing until a Host waits, then its code, and continues on the user's word", async () => {
  renderDialog()
  expect(screen.queryByRole("dialog")).toBeNull()
  const { answer } = await ask("K7QX")
  expect(screen.getByRole("dialog")).toHaveTextContent("K7QX")
  fireEvent.click(screen.getByRole("button", { name: "I approved it, continue" }))
  await expect(answer).resolves.toBe("retry")
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("asks without a code a Host did not give, and closing it calls the change off", async () => {
  renderDialog()
  const { answer } = await ask(null)
  expect(screen.getByRole("dialog")).not.toHaveTextContent("with this code")
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
  await expect(answer).resolves.toBe("cancel")
})
