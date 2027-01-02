/**
 * @jest-environment jsdom
 */
import { renderHook } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"

import enMessages from "@/i18n/messages/en.json"
import type { LibraryRunOutcome } from "@/lib/workflow/remote/library-run"

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), message: jest.fn(), warning: jest.fn() },
}))

import { useLibraryRunProblem, useLibraryRunReport } from "./use-library-run-report"

const use = <T,>(hook: () => T): T =>
  renderHook(hook, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        {children}
      </NextIntlClientProvider>
    ),
  }).result.current

const STARTED: LibraryRunOutcome[] = [
  { status: "queued" },
  { status: "already-queued" },
  { status: "started", workflowId: "wf_1", runId: "run_1" },
  { status: "started", workflowId: "wf_1", runId: "run_1", waiting: true },
  { status: "handed-off", targetRef: "studio" },
]
const NOT_STARTED: LibraryRunOutcome[] = [
  { status: "not-published" },
  { status: "changed" },
  { status: "missing" },
  { status: "source-unavailable", skillId: "digest" },
  { status: "dormant", count: 2 },
  { status: "refused", reason: "queue_full", detail: "Its queue is full." },
]

beforeEach(() => jest.clearAllMocks())

// The dialog used to say "started" for anything that did not throw (W05).
it("calls a run started only when it is, and says what happened otherwise", () => {
  const report = use(useLibraryRunReport)
  for (const outcome of [...STARTED, ...NOT_STARTED, { status: "cancelled" } as const]) {
    report("Digest", outcome)
  }
  expect(jest.mocked(toast.success).mock.calls.map(([text]) => text)).toEqual([
    "Digest is queued — it runs when your desktop is reachable.",
    "Digest is running.",
    "Digest waits for a free slot.",
    "Digest was sent to the Host that runs it (studio).",
  ])
  expect(jest.mocked(toast.message).mock.calls.map(([text]) => text)).toEqual([
    "Digest is already queued — it runs once when your desktop is back.",
  ])
})

it("opens the run that was started", () => {
  use(useLibraryRunReport)("Digest", { status: "started", workflowId: "wf_1", runId: "run_1" })
  const options = jest.mocked(toast.success).mock.calls[0][1] as {
    action: { label: string; onClick: () => void }
  }
  expect(options.action.label).toBe("Open")
  options.action.onClick()
  expect(push).toHaveBeenCalledWith(expect.stringContaining("run_1"))
})

it("gives a reason for each outcome that started nothing, and for no other", () => {
  const problem = use(useLibraryRunProblem)
  const reasons = NOT_STARTED.map((outcome) => problem("Digest", outcome))
  expect(new Set(reasons).size).toBe(NOT_STARTED.length)
  expect(reasons.every((text) => typeof text === "string" && text.length > 0)).toBe(true)
  expect(reasons.at(-1)).toBe("Digest didn't run: Its queue is full.")
  for (const outcome of [...STARTED, { status: "cancelled" } as const]) {
    expect(problem("Digest", outcome)).toBeUndefined()
  }
})
