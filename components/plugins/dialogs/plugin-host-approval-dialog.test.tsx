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
