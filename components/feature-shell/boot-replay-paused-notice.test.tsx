/** @jest-environment jsdom */
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import messages from "@/i18n/messages/en.json"
import { __resetTopicsForTesting, publishTopic } from "@/lib/runtime/topics"

import { BootReplayPausedNotice } from "./boot-replay-paused-notice"

const m = messages.featureShell.bootReplayPaused

function renderNotice(entries: Parameters<typeof BootReplayPausedNotice>[0]["entries"]) {
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <BootReplayPausedNotice entries={entries} />
    </NextIntlClientProvider>
  )
}

describe("BootReplayPausedNotice", () => {
  beforeEach(() => __resetTopicsForTesting())

  it("renders nothing where no gate is published", () => {
    renderNotice(["workflow-resume"])
    expect(screen.queryByTestId("boot-replay-paused")).not.toBeInTheDocument()
  })

  it("renders nothing while the page's entries hold nothing", () => {
    publishTopic("recovery.boot", { allowed: false, reason: "safeBoot" })
    publishTopic("recovery.bootReplayHolds", { "bot-stale-delivery": 2 })
    renderNotice(["workflow-resume"])
    expect(screen.queryByTestId("boot-replay-paused")).not.toBeInTheDocument()
  })

  it("counts what the page's entries hold and says why", () => {
    publishTopic("recovery.boot", { allowed: false, reason: "safeBoot" })
    publishTopic("recovery.bootReplayHolds", {
      "scheduler-pending-start": 2,
      "scheduler-catch-up": 1,
      "workflow-resume": 5,
    })
    renderNotice(["scheduler-pending-start", "scheduler-catch-up"])
    expect(screen.getByText("3 interrupted items are paused")).toBeInTheDocument()
    expect(screen.getByText(m.reason.safeBoot)).toBeInTheDocument()
  })

  it("resumes automatic tasks and hides once the gate opens", async () => {
    const user = userEvent.setup()
    const resume = jest.fn(async () => {
      publishTopic("recovery.boot", { allowed: true })
      return true
    })
    publishTopic("recovery.boot", { allowed: false, reason: "safeBoot", resume })
    publishTopic("recovery.bootReplayHolds", { "squad-recovery": 1 })
    renderNotice(["squad-recovery"])
    await user.click(screen.getByRole("button", { name: m.resume }))
    expect(resume).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("boot-replay-paused")).not.toBeInTheDocument()
  })

  it("says so when the resume was refused", async () => {
    const user = userEvent.setup()
    publishTopic("recovery.boot", {
      allowed: false,
      reason: "safeBoot",
      resume: async () => false,
    })
    publishTopic("recovery.bootReplayHolds", { "connector-inbound": 1 })
    renderNotice(["connector-inbound"])
    await user.click(screen.getByRole("button", { name: m.resume }))
    expect(await screen.findByText(m.resumeFailed)).toBeInTheDocument()
  })

  it("offers no resume for a policy that must be repaired first", () => {
    publishTopic("recovery.boot", { allowed: false, reason: "minimal" })
    publishTopic("recovery.bootReplayHolds", { "work-submission-outbox": 1 })
    renderNotice(["work-submission-outbox"])
    expect(screen.getByText(m.reason.minimal)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: m.resume })).not.toBeInTheDocument()
  })

  it("follows the holds as they change", () => {
    publishTopic("recovery.boot", { allowed: false, reason: "safeBoot" })
    renderNotice(["background-task-resume"])
    expect(screen.queryByTestId("boot-replay-paused")).not.toBeInTheDocument()
    act(() => publishTopic("recovery.bootReplayHolds", { "background-task-resume": 1 }))
    expect(screen.getByText("1 interrupted item is paused")).toBeInTheDocument()
  })
})
