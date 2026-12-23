/** @jest-environment jsdom */
import { DatabaseScopeChangedError } from "@/lib/db/schema"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import {
  asPartialRestore,
  captureRestoreTarget,
  isRestoreIncomplete,
  isRestoreTargetChanged,
  PartialBackupRestoreError,
} from "./restore-target"
import type { ImportSummary } from "./types"

const summaryOf = (over: Partial<ImportSummary> = {}): ImportSummary => ({
  added: {},
  overwritten: {},
  skipped: {},
  builtInsSkipped: {},
  ...over,
})

let databaseActive = true
jest.mock("@/lib/db/schema", () => {
  class DatabaseScopeChangedError extends Error {}
  return {
    DatabaseScopeChangedError,
    captureDatabaseScope: () => ({
      databaseName: "db",
      databaseEpoch: 3,
      isActive: () => databaseActive,
      assertActive() {
        if (!databaseActive) throw new DatabaseScopeChangedError("switched")
      },
    }),
  }
})

afterEach(() => {
  databaseActive = true
  clearActiveRuntimeTargetContext()
})

it("holds while the account and the runtime target stay", () => {
  const target = captureRestoreTarget()
  expect(target.databaseName).toBe("db")
  expect(target.isActive()).toBe(true)
  expect(() => target.assertActive()).not.toThrow()
})

it("fails after an account switch", () => {
  const target = captureRestoreTarget()
  databaseActive = false
  expect(target.isActive()).toBe(false)
  expect(() => target.assertActive()).toThrow(DatabaseScopeChangedError)
})

it("fails after a runtime target switch that kept the database", () => {
  const target = captureRestoreTarget()
  setActiveRuntimeTargetContext("account_1", "remote-host")
  expect(target.isActive()).toBe(false)
  let error: unknown
  try {
    target.assertActive()
  } catch (caught) {
    error = caught
  }
  expect(isRestoreTargetChanged(error)).toBe(true)
  expect(isRestoreTargetChanged(new Error("other"))).toBe(false)
})

describe("asPartialRestore", () => {
  it("reports what was committed before the failure", () => {
    const cause = new Error("disk full")
    const summary = summaryOf({ added: { skills: 0 }, overwritten: { characters: 1 } })
    const error = asPartialRestore(cause, summary, "messages")
    expect(error).toBeInstanceOf(PartialBackupRestoreError)
    expect(error).toMatchObject({
      message: "disk full",
      partialSummary: summary,
      failedSection: "messages",
      cause,
    })
    // An inner restore already said more precisely where it stopped.
    expect(asPartialRestore(error, summaryOf({ added: { skills: 9 } }), "sessions")).toBe(error)
  })

  it("leaves the failure alone when nothing was written", () => {
    const cause = new Error("disk full")
    const summary = summaryOf({ added: { skills: 0 }, skipped: { skills: 4 } })
    expect(asPartialRestore(cause, summary, "skills")).toBe(cause)
  })

  it("still says that the target changed", () => {
    const wrote = summaryOf({ added: { skills: 1 } })
    const changed = new DatabaseScopeChangedError("first", "second")
    expect(isRestoreTargetChanged(asPartialRestore(changed, wrote, "skills"))).toBe(true)
    expect(isRestoreTargetChanged(asPartialRestore(new Error("other"), wrote, "skills"))).toBe(
      false
    )
  })
})

it("tells a restore that left something out from a complete one", () => {
  const localStorage = { written: ["a"], skipped: ["b"], errors: [] }
  expect(isRestoreIncomplete(summaryOf())).toBe(false)
  expect(isRestoreIncomplete(summaryOf({ localStorage }))).toBe(false)
  expect(
    isRestoreIncomplete(
      summaryOf({ localStorage: { ...localStorage, errors: [{ key: "c", error: "quota" }] } })
    )
  ).toBe(true)
  expect(
    isRestoreIncomplete(
      summaryOf({ missingPetAssets: [{ kind: "live2d", id: "m", reason: "absent" } as never] })
    )
  ).toBe(true)
})
