/** @jest-environment jsdom */
import { useCallback, useState } from "react"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
const listTargets = jest.fn()
jest.mock("@/lib/skills/recording/recorder-client", () => ({
  recordListCaptureTargets: () => listTargets(),
}))

import type { CaptureTarget } from "@/lib/skills/recording/types"
import { CaptureTargetList } from "./capture-target-list"

const target = (patch: Partial<CaptureTarget> = {}): CaptureTarget => ({
  windowId: 1,
  processId: 10,
  appName: "Safari",
  title: "Invoices",
  focused: false,
  minimized: false,
  ...patch,
})

const changed = jest.fn()
function Picker({ initial = null, byHand }: { initial?: CaptureTarget | null; byHand?: boolean }) {
  const [picked, setPicked] = useState(initial)
  const change = useCallback((next: CaptureTarget | null) => {
    changed(next)
    setPicked(next)
  }, [])
  return (
    <CaptureTargetList
      byHand={byHand}
      hint="Only this one"
      label="Windows"
      onTargetChange={change}
      target={picked}
    />
  )
}

beforeEach(() => {
  changed.mockClear()
  listTargets.mockReset().mockResolvedValue([])
})

it("names the list and what picking one means", async () => {
  listTargets.mockResolvedValue([target()])
  render(<Picker />)
  expect(await screen.findByRole("radiogroup", { name: "Windows" })).toBeInTheDocument()
  expect(screen.getByText("Only this one")).toBeInTheDocument()
})

it("clears the selection when the list cannot be read", async () => {
  // Failing closed matters: without a target nothing starts, where a silent
  // fallback would have meant the whole desktop.
  listTargets.mockRejectedValue(new Error("ipc down"))
  render(<Picker initial={target()} />)
  expect(await screen.findByText("failed")).toBeInTheDocument()
  expect(changed).toHaveBeenCalledWith(null)
})

it("says so when nothing else is open", async () => {
  render(<Picker />)
  expect(await screen.findByText("empty")).toBeInTheDocument()
})

it("flags a minimized window", async () => {
  listTargets.mockResolvedValue([target({ minimized: true })])
  render(<Picker />)
  expect(await screen.findByText("minimized")).toBeInTheDocument()
})

it("keeps what the person picked when the list is read again", async () => {
  const zed = target({ windowId: 2, appName: "Zed", title: "main.rs" })
  listTargets.mockResolvedValue([target({ focused: true }), zed])
  const user = userEvent.setup()
  render(<Picker />)
  await user.click(await screen.findByText("Zed"))
  await user.click(screen.getByRole("button", { name: "refresh" }))
  await waitFor(() => expect(listTargets).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(3))
  expect(changed).toHaveBeenLastCalledWith(zed)
  expect(screen.getByRole("radio", { name: /Zed/ })).toBeChecked()
})

it("does not put an earlier pick back when a slow list arrives", async () => {
  const zed = target({ windowId: 2, appName: "Zed", title: "main.rs" })
  const windows = [target({ focused: true }), zed]
  listTargets.mockResolvedValueOnce(windows)
  let arrive!: (list: CaptureTarget[]) => void
  listTargets.mockReturnValueOnce(new Promise((resolve) => (arrive = resolve)))
  const user = userEvent.setup()
  render(<Picker />)
  await screen.findByText("Zed")
  await user.click(screen.getByRole("button", { name: "refresh" }))
  await user.click(screen.getByText("Zed"))
  await act(async () => arrive(windows))
  expect(screen.getByRole("radio", { name: /Zed/ })).toBeChecked()
})

describe("when something will click in the window", () => {
  it("picks none for the person", async () => {
    listTargets.mockResolvedValue([target({ focused: true })])
    render(<Picker byHand />)
    expect(await screen.findByRole("radio", { name: /Safari/ })).not.toBeChecked()
    expect(changed).toHaveBeenLastCalledWith(null)
  })

  it("does not take a minimized one, also when it was picked before", async () => {
    const gone = target({ minimized: true })
    listTargets.mockResolvedValue([gone, target({ windowId: 2, appName: "Zed" })])
    render(<Picker byHand initial={gone} />)
    expect(await screen.findByRole("radio", { name: /Safari/ })).toBeDisabled()
    expect(screen.getByText("minimizedUnusable")).toBeInTheDocument()
    expect(changed).toHaveBeenLastCalledWith(null)
  })
})
