/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"

import { CheckpointAction } from "./checkpoint-action"
import { TooltipProvider } from "@/components/ui/tooltip"

const rewindFilesMock = jest.fn()
const toastSuccess = jest.fn()
const toastWarning = jest.fn()

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}))
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    warning: (...args: unknown[]) => toastWarning(...args),
  },
}))
jest.mock("@/lib/ai/agent/execution/feature-flags", () => ({
  isAgentExecutionFlagEnabled: () => true,
  subscribeToAgentExecutionFlags: () => () => {},
}))

describe("CheckpointAction", () => {
  beforeEach(() => jest.resetAllMocks())

  const renderAction = (enabled = true) =>
    render(
      <TooltipProvider>
        <CheckpointAction checkpointId="u-1" enabled={enabled} rewindFiles={rewindFilesMock} />
      </TooltipProvider>
    )

  it("previews with dry-run before performing a confirmed rewind", async () => {
    rewindFilesMock
      .mockResolvedValueOnce({ status: "ready", paths: ["src/a.ts"] })
      .mockResolvedValueOnce({ status: "ready", paths: ["src/a.ts"] })
    renderAction()

    fireEvent.click(screen.getByRole("button", { name: "action" }))
    await screen.findByText(/src\/a\.ts/)
    expect(rewindFilesMock).toHaveBeenNthCalledWith(1, "u-1", true)

    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    await waitFor(() => expect(rewindFilesMock).toHaveBeenCalledTimes(2))
    expect(rewindFilesMock).toHaveBeenNthCalledWith(2, "u-1", false)
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("restored:1"))
    expect(screen.queryByRole("alertdialog")).toBeNull()
  })

  it.each([
    ["the SDK refuses", { status: "unavailable", reason: "no checkpoint" }, "no checkpoint"],
    ["the answer says nothing", { status: "unknown", paths: ["src/a.ts"] }, "status.unknown"],
    ["nothing would change", { status: "ready", paths: [] }, "alreadyMatches"],
  ])("offers no restore when %s", async (_name, plan, shown) => {
    rewindFilesMock.mockResolvedValue(plan)
    renderAction()

    fireEvent.click(screen.getByRole("button", { name: "action" }))
    await screen.findByText((_text, node) => node?.textContent?.endsWith(shown) ?? false, {
      selector: "p, [data-slot=badge]",
    })
    const confirm = screen.getByRole("button", { name: "confirm" })
    expect(confirm).toBeDisabled()
    fireEvent.click(confirm)
    expect(rewindFilesMock).toHaveBeenCalledTimes(1)
  })

  it("keeps a refused restore on screen with its reason", async () => {
    rewindFilesMock
      .mockResolvedValueOnce({ status: "ready", paths: ["src/a.ts"] })
      .mockResolvedValueOnce({ status: "unavailable", reason: "backup missing" })
    renderAction()

    fireEvent.click(screen.getByRole("button", { name: "action" }))
    await screen.findByText("src/a.ts")
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("restoreRefused:backup missing")
    expect(toastSuccess).not.toHaveBeenCalled()
  })

  it("names the files it left as they were", async () => {
    rewindFilesMock
      .mockResolvedValueOnce({ status: "ready", paths: ["src/a.ts", "src/b.ts"], skipped: 1 })
      .mockResolvedValueOnce({ status: "ready", paths: ["src/a.ts"], skipped: 2 })
    renderAction()

    fireEvent.click(screen.getByRole("button", { name: "action" }))
    await screen.findByText("skipped:1")
    fireEvent.click(screen.getByRole("button", { name: "confirm" }))
    await waitFor(() => expect(toastWarning).toHaveBeenCalledWith("restored:1 skipped:2"))
  })

  it("surfaces preview failures without enabling confirmation", async () => {
    rewindFilesMock.mockRejectedValue(new Error("unsupported"))
    renderAction()

    fireEvent.click(screen.getByRole("button", { name: "action" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("previewFailed")
    expect(screen.getByRole("button", { name: "confirm" })).toBeDisabled()
  })

  it("does not render outside a supported active execution", () => {
    renderAction(false)
    expect(screen.queryByRole("button", { name: "action" })).toBeNull()
  })
})
