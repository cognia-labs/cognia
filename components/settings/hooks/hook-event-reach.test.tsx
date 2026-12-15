/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"
import MANIFEST from "@/protocol/agent-capabilities.json"
import { HookEventReach, hookEventReach } from "./hook-event-reach"

jest.mock("next-intl", () => ({
  useTranslations:
    () =>
    (key: string, values?: Record<string, unknown>): string =>
      values ? `${key}:${JSON.stringify(values)}` : key,
}))

const table = MANIFEST as unknown as {
  hookEntryPoints: Record<string, { events: Record<string, { effects: string[] }> }>
  protocols: Record<string, { hooks: { events: Record<string, { effects: string[] }> } }>
}

describe("hookEventReach", () => {
  it("shows handler support only at entry points that fire the event", () => {
    const rows = hookEventReach("PreToolUse")
    expect(rows.find((row) => row.id === "claude-agent-sdk")?.handlers).toContain("agent")
    expect(rows.find((row) => row.id === "ai-sdk")?.handlers).toEqual(["command", "http", "plugin"])
    for (const row of rows.filter((row) => row.kind === "protocol")) {
      expect(row.handlers).toEqual(row.cell.effects.length ? ["command", "http"] : [])
    }
  })
  it("lists every entry point of the capability table, Cognia's runtimes first", () => {
    const rows = hookEventReach("PreToolUse")
    expect(rows.map((row) => row.id)).toEqual([
      ...Object.keys(table.hookEntryPoints),
      ...Object.keys(table.protocols),
    ])
    expect(rows.slice(0, 2).every((row) => row.kind === "runtime")).toBe(true)
  })

  it("reads each cell from the table, and an unlisted event as no seam", () => {
    const rows = hookEventReach("PreToolUse")
    const sdk = rows.find((row) => row.id === "claude-agent-sdk")!
    expect(sdk.cell.effects).toEqual(
      table.hookEntryPoints["claude-agent-sdk"].events.PreToolUse.effects
    )
    // An event a protocol row leaves out never fires there.
    const unlisted = hookEventReach("FileChanged").find(
      (row) => row.kind === "protocol" && !table.protocols[row.id].hooks.events.FileChanged
    )
    expect(unlisted?.cell).toEqual({ effects: [], reasonKey: "noSeam" })
  })
})

describe("HookEventReach", () => {
  it("summarizes how many agents fire and block, and lists each on demand", () => {
    render(<HookEventReach event="PreToolUse" />)
    const rows = hookEventReach("PreToolUse")
    const firing = rows.filter((row) => row.cell.effects.length > 0).length
    const blocking = rows.filter((row) => row.cell.effects.includes("deny")).length
    expect(screen.getByTestId("hook-event-reach-summary")).toHaveTextContent(
      `summary:${JSON.stringify({ firing, total: rows.length, blocking })}`
    )

    fireEvent.click(screen.getByTestId("hook-event-reach-toggle"))
    const sdk = screen.getByTestId("hook-event-reach-claude-agent-sdk")
    // Strongest effect first, translated.
    expect(sdk).toHaveAttribute("data-effects", "deny ask rewrite inject")
    expect(sdk).toHaveTextContent("runtimes.claude-agent-sdk")
    expect(sdk).toHaveTextContent("effects.deny")
  })

  it("says why an event does nothing on an agent", () => {
    render(<HookEventReach event="SessionEnd" />)
    fireEvent.click(screen.getByTestId("hook-event-reach-toggle"))
    // The table marks SessionEnd observe-only on the SDK rail.
    const sdk = screen.getByTestId("hook-event-reach-claude-agent-sdk")
    expect(sdk).toHaveAttribute("data-effects", "observe")
    expect(sdk).toHaveTextContent("reasons.observeOnly")
  })
})

const mockProbe = jest.fn()
jest.mock("@/lib/tauri/fleet", () => ({ fleetCodexHooksCapabilities: () => mockProbe() }))

it("checks native Codex events only on demand and never promotes unknown or degraded events", async () => {
  mockProbe
    .mockResolvedValueOnce({ state: "probed", effectiveEvents: ["PreToolUse", "FileChanged"] })
    .mockResolvedValueOnce({ state: "degraded", effectiveEvents: ["PreToolUse"] })
  const { rerender } = render(<HookEventReach event="PreToolUse" />)
  fireEvent.click(screen.getByRole("button", { name: "toggle" }))
  expect(mockProbe).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "probe" }))
  expect(await screen.findByText("probeSupported")).toBeInTheDocument()
  rerender(<HookEventReach event="FileChanged" />)
  expect(screen.getByText("probeUnsupported")).toBeInTheDocument()
  expect(mockProbe).toHaveBeenCalledTimes(1)
  rerender(<HookEventReach event="PreToolUse" />)
  fireEvent.click(screen.getByRole("button", { name: "probe" }))
  expect(await screen.findByText("probeUnavailable")).toBeInTheDocument()
  expect(screen.queryByText("probeSupported")).not.toBeInTheDocument()
})
