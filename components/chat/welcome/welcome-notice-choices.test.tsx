/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { KeyRoundIcon, MonitorIcon } from "lucide-react"

import type { WelcomeNotice, WelcomeNoticeAction } from "@/lib/chat/welcome-notice"

import { WelcomeNoticeActionMenu, WelcomeNoticeChoiceCards } from "./welcome-notice-choices"

const onKey = jest.fn()
const onLocal = jest.fn()

const choices: WelcomeNoticeAction = {
  kind: "choices",
  label: "Connect model",
  heading: "Choose how to connect",
  choices: [
    {
      id: "key",
      icon: KeyRoundIcon,
      title: "API key",
      description: "Any provider",
      onSelect: onKey,
    },
    {
      id: "local",
      icon: MonitorIcon,
      title: "On this machine",
      description: "No key needed",
      onSelect: onLocal,
    },
  ],
}

beforeEach(() => {
  onKey.mockClear()
  onLocal.mockClear()
})

describe("WelcomeNoticeActionMenu", () => {
  it("runs a run action straight from its trigger", async () => {
    const onSelect = jest.fn()
    render(
      <WelcomeNoticeActionMenu action={{ kind: "run", label: "Retry", onSelect }}>
        <button type="button">Retry</button>
      </WelcomeNoticeActionMenu>
    )
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }))
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("welcome-notice-choices")).toBeNull()
  })

  it("opens a choices action as a menu under its heading, and runs the picked choice", async () => {
    const user = userEvent.setup()
    render(
      <WelcomeNoticeActionMenu action={choices}>
        <button type="button">Connect model</button>
      </WelcomeNoticeActionMenu>
    )
    expect(screen.queryByTestId("welcome-notice-choices")).toBeNull()
    await user.click(screen.getByRole("button", { name: "Connect model" }))

    const menu = await screen.findByTestId("welcome-notice-choices")
    expect(menu).toHaveTextContent("Choose how to connect")
    expect(screen.getByTestId("welcome-notice-choice-key")).toHaveTextContent("API key")
    expect(screen.getByTestId("welcome-notice-choice-key")).toHaveTextContent("Any provider")

    await user.click(screen.getByRole("menuitem", { name: /On this machine/ }))
    expect(onLocal).toHaveBeenCalledTimes(1)
    expect(onKey).not.toHaveBeenCalled()
  })
})

describe("WelcomeNoticeChoiceCards", () => {
  const notice: WelcomeNotice = {
    title: "Connect a model, and what you write can be sent",
    blocksSend: true,
    action: choices,
  }

  it("lays the choices out as cards under the notice's title", async () => {
    render(<WelcomeNoticeChoiceCards notice={notice} />)
    expect(screen.getByRole("region", { name: notice.title })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: notice.title })).toBeInTheDocument()
    expect(screen.getByTestId("welcome-notice-card-key")).toHaveTextContent("API keyAny provider")

    await userEvent.setup().click(screen.getByTestId("welcome-notice-card-key"))
    expect(onKey).toHaveBeenCalledTimes(1)
  })

  it("draws nothing for a notice without choices", () => {
    const { container } = render(
      <WelcomeNoticeChoiceCards
        notice={{ ...notice, action: { kind: "run", label: "Retry", onSelect: jest.fn() } }}
      />
    )
    expect(container).toBeEmptyDOMElement()
    const bare = render(<WelcomeNoticeChoiceCards notice={{ ...notice, action: undefined }} />)
    expect(bare.container).toBeEmptyDOMElement()
  })
})
