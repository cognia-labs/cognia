import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("@/lib/share/save-file", () => ({ saveHeldFile: jest.fn() }))

import { saveHeldFile } from "@/lib/share/save-file"

import { SaveStatus, useSaveHeldFile } from "./save-status"

const save = jest.mocked(saveHeldFile)

function Harness() {
  const saving = useSaveHeldFile()
  const run = () => void saving.save(new Blob(["x"]), "x.txt")
  return (
    <>
      <button type="button" onClick={run}>
        Keep
      </button>
      {saving.result ? <SaveStatus result={saving.result} onRetry={run} /> : null}
    </>
  )
}

it("offers to save again only what was not kept", () => {
  const { rerender } = render(<SaveStatus result="saved" onRetry={jest.fn()} />)
  expect(screen.getByRole("status")).toHaveTextContent("Saved to this device.")
  for (const result of ["downloaded", "shared"] as const) {
    rerender(<SaveStatus result={result} onRetry={jest.fn()} />)
    expect(screen.getByRole("status")).toHaveTextContent(/^Handed to/)
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  }
  rerender(<SaveStatus result="cancelled" onRetry={jest.fn()} />)
  expect(screen.getByRole("status")).toHaveTextContent("Not saved.")
  expect(screen.getByRole("button", { name: "Save again" })).toBeInTheDocument()
})

it("reports a failed save and the one after it (S08)", async () => {
  const user = userEvent.setup()
  save.mockResolvedValueOnce({ kind: "error", message: "disk full" })
  save.mockResolvedValueOnce({ kind: "saved" })
  render(<Harness />)
  await user.click(screen.getByRole("button", { name: "Keep" }))
  expect(await screen.findByRole("alert")).toHaveTextContent("couldn’t save")
  await user.click(screen.getByRole("button", { name: "Save again" }))
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved to this device."))
  expect(save).toHaveBeenCalledTimes(2)
})
