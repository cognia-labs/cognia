import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  applyEvalRecommendation,
  previewConfigurationDiff,
  rollbackEvalRecommendation,
  type EvalConfigurationTarget,
} from "./recommendation-application"

describe("recommendation application", () => {
  const target: EvalConfigurationTarget = {
    targetType: "default-model",
    targetId: "global",
  }

  describe("reviewed recommendations", () => {
    const restore = setupDbTestFixture({ seeded: false })
    beforeEach(restore)

    it.each(["current", "invalidated", "edited"])(
      "checks the review at commit and preserves concurrent edits (%s)",
      async (mode) => {
        const db = getDb()
        const experimentId = "experiment"
        const batchId = "batch"
        await db.evalReviewBatches.add({
          id: batchId,
          experimentId,
          status: "open",
          blindedAssignmentDigest: "pairs",
          reviewRevision: 1,
          createdAt: 1,
          updatedAt: 1,
        })
        const preview = { id: "rec", evidenceDigest: "digest" }
        await db.evalRecommendations.add({
          ...preview,
          experimentId,
          createdAt: 2,
          reviewRevision: { batchId, revision: 1 },
          result: {
            status: "recommended",
            recommendedVariantId: "a",
            paretoVariantIds: ["a"],
            utilityByVariant: { a: 1 },
            excluded: [],
          },
        })
        let current: Record<string, unknown> = { modelId: "before" }
        const apply = applyEvalRecommendation(
          experimentId,
          target,
          { providerId: "openai", modelId: "new" },
          {
            read: async () => current,
            write: async (_, value) => {
              if (mode !== "current" && value.modelId === "new") {
                await db.evalReviewBatches.update(batchId, { reviewRevision: 2 })
                if (mode === "edited") {
                  current = { modelId: "manual" }
                  return
                }
              }
              current = value
            },
            saveRecord: async (row) => void (await db.evalConfigurationApplies.add(row)),
            getRecord: jest.fn(),
            updateRecord: jest.fn(),
            now: Date.now,
            newId: () => "apply",
          },
          preview
        )
        if (mode === "current") await expect(apply).resolves.toMatchObject({ id: "apply" })
        else await expect(apply).rejects.toThrow(/changed/i)
        expect(current.modelId).toBe(
          mode === "current" ? "new" : mode === "edited" ? "manual" : "before"
        )
        expect(await db.evalConfigurationApplies.count()).toBe(mode === "current" ? 1 : 0)
      }
    )
  })

  it("shows a stable field-level diff before explicit application", () => {
    expect(
      previewConfigurationDiff(
        { providerId: "old", modelId: "old-model", temperature: 0.2 },
        { providerId: "new", modelId: "new-model", temperature: 0.2 }
      )
    ).toEqual([
      { path: "modelId", before: "old-model", after: "new-model" },
      { path: "providerId", before: "old", after: "new" },
    ])
  })

  it("stores the previous configuration and rolls back exactly once", async () => {
    let current: Record<string, unknown> = { providerId: "old", modelId: "old-model" }
    const records = new Map<string, Record<string, unknown>>()
    const deps = {
      read: jest.fn(async () => current),
      write: jest.fn(async (_target: EvalConfigurationTarget, value: Record<string, unknown>) => {
        current = value
      }),
      saveRecord: jest.fn(
        async (record: { id: string }) => void records.set(record.id, record as never)
      ),
      getRecord: jest.fn(async (id: string) => records.get(id) as never),
      updateRecord: jest.fn(async (id: string, patch: Record<string, unknown>) => {
        Object.assign(records.get(id)!, patch)
      }),
      now: () => 100,
      newId: () => "apply-1",
    }

    const application = await applyEvalRecommendation(
      "experiment-1",
      target,
      { providerId: "new", modelId: "new-model" },
      deps
    )
    expect(current).toEqual({ providerId: "new", modelId: "new-model" })
    expect(application.previousConfiguration).toEqual({ providerId: "old", modelId: "old-model" })

    await rollbackEvalRecommendation(application.id, deps)
    expect(current).toEqual({ providerId: "old", modelId: "old-model" })
    await expect(rollbackEvalRecommendation(application.id, deps)).rejects.toThrow(/already/i)
  })

  it("reverts a character patch without overwriting unrelated changes", async () => {
    const character = { model: "old", systemPrompt: "keep", permissionMode: "ask" }
    let record: import("@/lib/db/eval-lab").EvalConfigurationApplyRow | undefined
    const deps: import("./recommendation-application").EvalConfigurationApplicationDeps = {
      read: async () => character,
      write: async (_, patch) => {
        Object.assign(character, patch)
      },
      getRecord: async () => record,
      saveRecord: async (row) => {
        record = row
      },
      updateRecord: jest.fn(),
      newId: () => "a",
      now: Date.now,
    }
    await applyEvalRecommendation(
      "e",
      { targetType: "character", targetId: "c" },
      { model: "new" },
      deps
    )
    character.systemPrompt = "edited"
    await rollbackEvalRecommendation("a", deps)
    expect(character).toEqual({ model: "old", systemPrompt: "edited", permissionMode: "ask" })
  })

  it("refuses rollback when the target changed after application", async () => {
    const record = {
      id: "apply-1",
      experimentId: "experiment-1",
      ...target,
      previousConfiguration: { modelId: "old" },
      appliedConfiguration: { modelId: "recommended" },
      appliedAt: 1,
    }
    const deps = {
      read: async () => ({ modelId: "manually-changed" }),
      write: jest.fn(),
      saveRecord: jest.fn(),
      getRecord: async () => record,
      updateRecord: jest.fn(),
      now: () => 2,
      newId: () => "unused",
    }

    await expect(rollbackEvalRecommendation(record.id, deps)).rejects.toThrow(/changed/i)
    expect(deps.write).not.toHaveBeenCalled()
  })
})
