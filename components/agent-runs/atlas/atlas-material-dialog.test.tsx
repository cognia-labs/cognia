/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import { atlasSourceFixture } from "./atlas-fixture"
import { AtlasMaterialDialog } from "./atlas-material-dialog"

const mockMaterial = jest.fn()
jest.mock("@/hooks/agent-runs/use-run-collaboration", () => ({
  useRunMaterial: (...args: unknown[]) => mockMaterial(...args),
}))

const [material] = atlasSourceFixture().materials
const onClose = jest.fn()
const open = (state: object) => {
  mockMaterial.mockReturnValue(state)
  return render(<AtlasMaterialDialog runId="run" material={material} onClose={onClose} />)
}

it("shows the text as it is, and closes", () => {
  open({ status: "ready", text: "<b>One</b>\n  page", truncated: false })
  expect(mockMaterial).toHaveBeenCalledWith("run", "e1")
  expect(screen.getByRole("dialog", { name: "Smallest sample" })).toBeInTheDocument()
  expect(screen.getByText("<b>One</b>", { exact: false }).textContent).toBe("<b>One</b>\n  page")
  expect(screen.queryByText(/^Shortened/)).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: /close/i }))
  expect(onClose).toHaveBeenCalled()
})

it.each([
  [{ status: "ready", text: "…", truncated: true }, /^Shortened/],
  [{ status: "absent" }, /cannot be shown as text/],
  [{ status: "failed" }, /could not be read/],
])("says what is missing: %j", (state, message) => {
  open(state)
  expect(screen.getByText(message)).toBeInTheDocument()
})
