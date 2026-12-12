/**
 * @jest-environment jsdom
 */
import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createFakeMeetingHost } from "../meeting.test-helpers"
import { MeetingRuntime } from "../runtime"
import { CreateSessionDialog } from "./create-session-dialog"
import { en, registerMeetingsI18n, unregisterMeetingsI18n } from "./ui.test-helpers"

beforeAll(registerMeetingsI18n)
afterAll(unregisterMeetingsI18n)
afterEach(cleanup)

describe("CreateSessionDialog prefill", () => {
  it("fills the form from the prefill when it opens or the prefill changes, and keeps edits otherwise", async () => {
    const user = userEvent.setup()
    const runtime = new MeetingRuntime(createFakeMeetingHost().ctx)
    const dialog = (props: {
      open: boolean
      initialTarget?: string
      initialTopic?: string
      initialPassword?: string
    }) => (
      <CreateSessionDialog
        runtime={runtime}
        connections={[]}
        onOpenChange={() => {}}
        onCreated={() => {}}
        {...props}
      />
    )

    const view = render(dialog({ open: true, initialTarget: "123456789" }))
    const target = () => screen.getByLabelText(en("create.targetLabel"))
    expect(target()).toHaveValue("123456789")

    await user.clear(target())
    await user.type(target(), "987654321")
    view.rerender(dialog({ open: true, initialTarget: "123456789" }))
    expect(target()).toHaveValue("987654321")

    // A pasted invitation while open replaces the target and opens the PIN.
    view.rerender(
      dialog({
        open: true,
        initialTarget: "555666777",
        initialTopic: "Weekly Sync",
        initialPassword: "2468",
      })
    )
    expect(target()).toHaveValue("555666777")
    expect(screen.getByLabelText(en("create.topicLabel"))).toHaveValue("Weekly Sync")
    expect(screen.getByLabelText(en("create.pinLabel"))).toHaveValue("2468")

    // Closing and reopening with the same prefill fills the form again.
    await user.clear(target())
    await user.type(target(), "111")
    view.rerender(
      dialog({
        open: false,
        initialTarget: "555666777",
        initialTopic: "Weekly Sync",
        initialPassword: "2468",
      })
    )
    view.rerender(
      dialog({
        open: true,
        initialTarget: "555666777",
        initialTopic: "Weekly Sync",
        initialPassword: "2468",
      })
    )
    expect(target()).toHaveValue("555666777")

    await runtime.dispose()
  })
})
