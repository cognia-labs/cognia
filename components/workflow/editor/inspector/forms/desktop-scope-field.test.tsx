import { act, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"

const mockDesktop = { cursorPosition: jest.fn(), pickAtPoint: jest.fn() }
jest.mock("@/lib/automation/client", () => ({
  desktop: {
    cursorPosition: (...args: unknown[]) => mockDesktop.cursorPosition(...args),
    pickAtPoint: (...args: unknown[]) => mockDesktop.pickAtPoint(...args),
  },
}))
const mockHasCapability = jest.fn()
jest.mock("@/lib/platform/capabilities", () => ({
  ...jest.requireActual("@/lib/platform/capabilities"),
  hasCapability: (cap: string) => mockHasCapability(cap),
}))

import { DesktopScopeField } from "./desktop-scope-field"

type Params = Record<string, unknown>

function Form({ initial }: { initial: Params }) {
  const [params, setParams] = useState(initial)
  return (
    <>
      <DesktopScopeField params={params} onChange={setParams} />
      <button onClick={() => setParams({ cooldownMs: 0 })}>other field</button>
      <output>{JSON.stringify(params)}</output>
    </>
  )
}

const stored = (): Params => JSON.parse(document.querySelector("output")!.textContent!)

const button = (name: string | RegExp) => screen.getByRole("button", { name })

async function seconds(count: number) {
  for (let second = 0; second < count; second++) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1_000)
    })
  }
}

beforeEach(() => {
  jest.useFakeTimers()
  mockHasCapability.mockReset().mockReturnValue(true)
  mockDesktop.cursorPosition.mockReset().mockResolvedValue({ x: 40, y: 60 })
  mockDesktop.pickAtPoint.mockReset().mockResolvedValue({
    elementRef: "ael1:save",
    name: "Save",
    controlType: "Button",
    windowTitle: "Notes",
  })
})
afterEach(() => jest.useRealTimers())

it("keeps the control under the pointer once the countdown ends", async () => {
  render(<Form initial={{ kinds: ["focus-changed"] }} />)
  expect(screen.getByText("The whole desktop")).toBeInTheDocument()
  fireEvent.click(button("Pick a control"))
  expect(screen.getByText(/Reading it in 3/)).toBeInTheDocument()
  await seconds(2)
  expect(mockDesktop.cursorPosition).not.toHaveBeenCalled()
  await seconds(1)

  expect(mockDesktop.pickAtPoint).toHaveBeenCalledWith({ x: 40, y: 60 }, { surface: "workflow" })
  expect(stored()).toEqual({
    kinds: ["focus-changed"],
    scope: "ael1:save",
    scopeLabel: "Save · Notes",
  })
  expect(screen.getByText("Save · Notes")).toBeInTheDocument()

  fireEvent.click(button("Listen to the whole desktop"))
  expect(stored().scope).toBeUndefined()
  expect(stored().scopeLabel).toBeUndefined()
})

it("keeps what was edited while it counted down", async () => {
  render(<Form initial={{}} />)
  fireEvent.click(button("Pick a control"))
  await seconds(2)
  fireEvent.click(button("other field"))
  await seconds(1)
  expect(stored()).toMatchObject({ cooldownMs: 0, scope: "ael1:save" })
})

it("reads nothing once cancelled", async () => {
  render(<Form initial={{}} />)
  fireEvent.click(button("Pick a control"))
  await seconds(1)
  fireEvent.click(button("Cancel"))
  await seconds(5)
  expect(mockDesktop.cursorPosition).not.toHaveBeenCalled()
  expect(stored()).toEqual({})
})

it("does not save a reference that ends with the running host", async () => {
  mockDesktop.pickAtPoint.mockResolvedValue({ elementRef: "42", name: "Row" })
  render(<Form initial={{ scope: "ael1:old", scopeLabel: "Old" }} />)
  fireEvent.click(button("Pick again"))
  await seconds(3)
  expect(stored()).toEqual({ scope: "ael1:old", scopeLabel: "Old" })
  expect(screen.getByRole("alert")).toHaveTextContent("Point at a larger part")
})

it("says why the control could not be read, and can be used again", async () => {
  mockDesktop.pickAtPoint.mockRejectedValueOnce(
    JSON.stringify({ code: "PERMISSION_DENIED", reason: "Accessibility is off" })
  )
  render(<Form initial={{}} />)
  fireEvent.click(button("Pick a control"))
  await seconds(3)
  expect(screen.getByRole("alert")).toHaveTextContent("Accessibility is off")
  fireEvent.click(button("Pick a control"))
  expect(screen.queryByRole("alert")).toBeNull()
  await seconds(3)
  expect(stored().scope).toBe("ael1:save")
})

it.each([["42"], [["42"]]])("asks to pick again when %j was saved", (scope) => {
  render(<Form initial={{ scope }} />)
  expect(screen.getByText("A control without a name")).toBeInTheDocument()
  expect(screen.getByText(/Pick it once more/)).toBeInTheDocument()
})

it("cannot pick away from the desktop app, but can still clear", () => {
  mockHasCapability.mockReturnValue(false)
  render(<Form initial={{ scope: "ael1:save", scopeLabel: "Save" }} />)
  expect(button("Pick again")).toBeDisabled()
  expect(screen.getByText(/in the desktop app/)).toBeInTheDocument()
  fireEvent.click(button("Listen to the whole desktop"))
  expect(stored().scope).toBeUndefined()
})
