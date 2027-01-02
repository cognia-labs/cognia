import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { UnsavedEditsGuard, useLeavePanel, useUnsavedEdits } from "./unsaved-edits"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

function Panel({ dirty, go }: { dirty: boolean; go: () => void }) {
  useUnsavedEdits("panel", dirty)
  const leave = useLeavePanel()
  return <button onClick={() => leave(go)}>leave</button>
}

const click = (name: string) => userEvent.click(screen.getByRole("button", { name }))

it("lets a panel without edits go at once", async () => {
  const go = jest.fn()
  render(<Panel dirty={false} go={go} />, { wrapper: UnsavedEditsGuard })
  await click("leave")
  expect(go).toHaveBeenCalledTimes(1)
})

it("asks first while there are edits, and stays when the user does", async () => {
  const go = jest.fn()
  render(<Panel dirty go={go} />, { wrapper: UnsavedEditsGuard })
  await click("leave")
  expect(screen.getByText("title")).toBeInTheDocument()
  await click("cancel")
  expect(go).not.toHaveBeenCalled()

  await click("leave")
  await click("discard")
  expect(go).toHaveBeenCalledTimes(1)
})

it("forgets the edits of a panel that was saved or unmounted", async () => {
  const go = jest.fn()
  const { rerender } = render(<Panel dirty go={go} />, { wrapper: UnsavedEditsGuard })
  rerender(<Panel dirty={false} go={go} />)
  await click("leave")
  expect(go).toHaveBeenCalledTimes(1)
})

it("asks nothing outside the guard", async () => {
  const go = jest.fn()
  render(<Panel dirty go={go} />)
  await click("leave")
  expect(go).toHaveBeenCalledTimes(1)
})
