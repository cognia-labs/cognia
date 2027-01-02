import type { Page } from "@playwright/test"
import {
  completedOnboarding,
  ensureAppMounted,
  setCogniaSettings,
  waitForTestGlobals,
} from "./db-reset"
import {
  assertLatestRunStatus,
  prepareWorkflowLibrary,
  prepareWorkflowPage,
} from "./workflow-spec-helpers"

jest.mock("./db-reset", () => ({
  completedOnboarding: { onboardingProgress: { completed: true } },
  ensureAppMounted: jest.fn(),
  setCogniaSettings: jest.fn(),
  waitForTestGlobals: jest.fn(),
}))
jest.mock("@playwright/test", () => ({
  expect: {
    poll: (read: () => Promise<string | undefined>) => ({
      toBe: async (expected: string) => {
        for (let attempt = 0; attempt < 4; attempt++) {
          if ((await read()) === expected) return
        }
        throw new Error("Polling exhausted")
      },
    }),
  },
}))

it("waits for the disposable Web account before setting onboarding on a fresh page", async () => {
  const page = {} as Page
  let ready!: () => void
  jest.mocked(ensureAppMounted).mockReturnValueOnce(
    new Promise<void>((resolve) => {
      ready = resolve
    })
  )
  const started = prepareWorkflowPage({ page })
  expect(ensureAppMounted).toHaveBeenCalledWith(page, { entry: "/", onboarding: "completed" })
  expect(setCogniaSettings).not.toHaveBeenCalled()
  ready()
  await started
  expect(setCogniaSettings).toHaveBeenCalledWith(page, completedOnboarding)
})

it("requests the library at startup for cases that open workflows by row", async () => {
  const page = { url: () => "http://localhost:3317/workflows" } as Page
  await prepareWorkflowLibrary({ page })
  expect(ensureAppMounted).toHaveBeenLastCalledWith(page, {
    entry: "/workflows",
    onboarding: "completed",
  })
  expect(setCogniaSettings).toHaveBeenLastCalledWith(page, completedOnboarding)
})

it("does not fall back to a direct editor link after an unexpected startup redirect", async () => {
  const page = { url: () => "http://localhost:3317/" } as Page
  await expect(prepareWorkflowLibrary({ page })).rejects.toThrow(/workflow library/i)
})

describe("workflow run polling", () => {
  it("waits for admission and completion after a durable pause", async () => {
    const evaluate = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "run-a", status: "pending" }])
      .mockResolvedValueOnce([{ id: "run-a", status: "waiting" }])
      .mockResolvedValueOnce([{ id: "run-a", status: "succeeded" }])
    await assertLatestRunStatus({ evaluate } as unknown as Page, "wf-a")
    expect(evaluate).toHaveBeenCalledTimes(4)
    expect(waitForTestGlobals).toHaveBeenCalledTimes(1)
    expect(jest.mocked(waitForTestGlobals).mock.invocationCallOrder[0]).toBeLessThan(
      evaluate.mock.invocationCallOrder[0]
    )
  })

  it.each([
    ["failed", "succeeded"],
    ["cancelled", "succeeded"],
    ["succeeded", "failed"],
  ] as const)("stops immediately on %s when expecting %s", async (actual, expected) => {
    const evaluate = jest.fn().mockResolvedValue([
      { id: "run-a", status: "running" },
      { id: "run-b", status: actual, error: { message: "step detail" } },
    ])
    await expect(
      assertLatestRunStatus({ evaluate } as unknown as Page, "wf-a", expected)
    ).rejects.toThrow(new RegExp(`run-b.*${actual}.*${expected}.*step detail`))
    expect(evaluate).toHaveBeenCalledTimes(1)
  })

  it("redacts credentials from a failing executor's diagnostic", async () => {
    const evaluate = jest
      .fn()
      .mockResolvedValue([
        { id: "run-a", status: "failed", error: { message: "Bearer e2e-test-fixture-token" } },
      ])
    await expect(assertLatestRunStatus({ evaluate } as unknown as Page, "wf-a")).rejects.toThrow(
      "Bearer [REDACTED]"
    )
  })
})
