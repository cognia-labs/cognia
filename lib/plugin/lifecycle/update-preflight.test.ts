import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import { PluginUpdateScopeReviewError, reviewUpdateManifest } from "./update-preflight"

const manifest = (over: object = {}) =>
  ({ id: "demo", version: "1.0.0", permissions: [], ...over }) as unknown as PluginManifest

it("lets an update that widens nothing through", () => {
  expect(reviewUpdateManifest(manifest(), manifest({ version: "1.1.0" }))).toBeNull()
})

it("asks for exactly what widened, and accepts only that approval", () => {
  const next = manifest({ version: "1.1.0", permissions: ["shell:execute"] })
  let review
  try {
    reviewUpdateManifest(manifest(), next)
  } catch (error) {
    expect(error).toBeInstanceOf(PluginUpdateScopeReviewError)
    review = (error as PluginUpdateScopeReviewError).review
  }
  expect(review?.details.permissions).toEqual(["shell:execute"])
  expect(() => reviewUpdateManifest(manifest(), next, { approvalKey: "stale" })).toThrow(
    PluginUpdateScopeReviewError
  )
  expect(reviewUpdateManifest(manifest(), next, { approvalKey: review!.approvalKey })).toEqual(
    review
  )
})

it("refuses a schema that drops tables without a migration for it", () => {
  const current = manifest({ dexie: { tables: [{ name: "notes", schema: "id" }] } })
  expect(() => reviewUpdateManifest(current, manifest({ version: "1.1.0" }))).toThrow(
    "require a new major version"
  )
  expect(() => reviewUpdateManifest(current, manifest({ version: "2.0.0" }))).toThrow(
    "no migration targets schema version 2"
  )
  expect(() => reviewUpdateManifest(undefined, manifest())).toThrow("manifest is unavailable")
})

describe("incident list indexes", () => {
  const withSchema = (schema: string) =>
    manifest({ version: "1.1.0", dexie: { tables: [{ name: "incidents", schema }] } })
  const current = manifest({
    dexie: { tables: [{ name: "incidents", schema: "&id, status, updatedAt, sessionId" }] },
  })

  it("allows additive non-unique indexes on an existing store without a data migration", () => {
    expect(
      reviewUpdateManifest(
        current,
        withSchema(
          "&id,status,updatedAt,sessionId,[sessionId+status+updatedAt+id],[status+updatedAt+id]"
        )
      )
    ).toBeNull()
    expect(
      reviewUpdateManifest(current, withSchema("&id,sessionId,status,updatedAt,kind"))
    ).toBeNull()
  })

  it.each([
    "++id, status, updatedAt, sessionId",
    "&id, status, updatedAt",
    "&id, status, updatedAt, sessionId, &newKey",
    "&id, &status, updatedAt, sessionId",
    "&id, status, updatedAt, sessionId, *status",
  ])("requires a migration for a replacement or uniqueness constraint in %s", (schema) => {
    expect(() => reviewUpdateManifest(current, withSchema(schema))).toThrow("require a new major")
  })
})
