/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { TooltipProvider } from "@/components/ui/tooltip"
import { followUpChoiceOf } from "@/lib/chat/follow-up-intent"

import { FollowUpSendButton, type FollowUpSendButtonProps } from "./follow-up-send-button"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("@/lib/platform/os", () => ({ usesAppleModifierGlyphs: () => true }))

function renderButton(overrides: Partial<FollowUpSendButtonProps> = {}) {
  const props: FollowUpSendButtonProps = {
    state: { disabled: false, busy: false },
    choice: followUpChoiceOf("steer", null),
    onSend: jest.fn(),
    onStopAndSend: jest.fn(),
    busyLabel: "sending",
    buttonClass: "size-9",
    isMobile: false,
    sendOnEnter: true,
    ...overrides,
  }
  render(
    <TooltipProvider>
      <FollowUpSendButton {...props} />
    </TooltipProvider>
  )
  return props
}

it("names the default intent on the main half and sends it", async () => {
  const props = renderButton()
  const main = screen.getByTestId("composer-send-follow-up")
  expect(main).toHaveAccessibleName("steerLabel")
  expect(main).toHaveAttribute("data-intent", "steer")
  expect(main).toHaveTextContent("steer")
  await userEvent.click(main)
  expect(props.onSend).toHaveBeenCalledWith("steer")
})

it("follows a queue default", async () => {
  const props = renderButton({ choice: followUpChoiceOf("queue", null) })
  const main = screen.getByTestId("composer-send-follow-up")
  expect(main).toHaveAccessibleName("queueLabel")
  await userEvent.click(main)
  expect(props.onSend).toHaveBeenCalledWith("queue")
})

it("offers both intents and stop-and-send in the menu, with their keys", async () => {
  const props = renderButton()
  await userEvent.click(screen.getByTestId("composer-follow-up-menu"))
  expect(screen.getByTestId("composer-follow-up-steer")).toHaveTextContent("⏎")
  expect(screen.getByTestId("composer-follow-up-queue")).toHaveTextContent("⌥⏎")
  await userEvent.click(screen.getByTestId("composer-follow-up-queue"))
  expect(props.onSend).toHaveBeenCalledWith("queue")

  await userEvent.click(screen.getByTestId("composer-follow-up-menu"))
  await userEvent.click(screen.getByTestId("composer-follow-up-stop-send"))
  expect(props.onStopAndSend).toHaveBeenCalledTimes(1)
})

it("names the modifier send keys when Enter inserts newlines", async () => {
  renderButton({ sendOnEnter: false })
  await userEvent.click(screen.getByTestId("composer-follow-up-menu"))
  expect(screen.getByTestId("composer-follow-up-queue")).toHaveTextContent("⌥⌘⏎")
})

it("disables Steer with the reason and queues when the turn takes no live input", async () => {
  const props = renderButton({ choice: followUpChoiceOf("steer", "fusion") })
  const main = screen.getByTestId("composer-send-follow-up")
  expect(main).toHaveAttribute("data-intent", "queue")
  await userEvent.click(screen.getByTestId("composer-follow-up-menu"))
  const steer = screen.getByTestId("composer-follow-up-steer")
  expect(steer).toHaveAttribute("data-disabled")
  expect(steer).toHaveTextContent("blocked.fusion")
  await userEvent.click(steer)
  expect(props.onSend).not.toHaveBeenCalled()
})

it("leaves stop-and-send out when the host has no such control", async () => {
  renderButton({ onStopAndSend: undefined })
  await userEvent.click(screen.getByTestId("composer-follow-up-menu"))
  expect(screen.queryByTestId("composer-follow-up-stop-send")).toBeNull()
})

it("shows a spinner and the busy name while the follow-up is on its way", () => {
  renderButton({ state: { disabled: true, busy: true } })
  expect(screen.getByTestId("composer-send-follow-up")).toHaveAccessibleName("sending")
  expect(screen.getByTestId("composer-follow-up-menu")).toBeDisabled()
})
