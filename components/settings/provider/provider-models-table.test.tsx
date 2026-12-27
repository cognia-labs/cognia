import type { ManagedModel } from "./managed-models"
import { nextSort, sortModels } from "./provider-models-table"

const model = (id: string, over: Partial<ManagedModel> = {}): ManagedModel => ({
  id,
  name: id,
  origin: "listed",
  usable: true,
  metadata: {},
  ...over,
})
const models = [
  model("cheap", {
    metadata: { contextLength: 8_000, pricing: { promptPer1M: 1, completionPer1M: 2 } },
    catalog: { id: "cheap", releaseDate: "2025-01-01" },
  }),
  model("bare"),
  model("dear", {
    metadata: { contextLength: 200_000, pricing: { promptPer1M: 5, completionPer1M: 20 } },
    catalog: { id: "dear", releaseDate: "2026-06-01" },
  }),
  model("half-priced", { metadata: { pricing: { promptPer1M: 1 } } }),
]
const ids = (sort: Parameters<typeof sortModels>[1]) =>
  sortModels(models, sort).map((entry) => entry.id)

describe("sortModels", () => {
  it("keeps catalog order without a sort", () => {
    expect(sortModels(models, null)).toBe(models)
  })

  it.each(["context", "price", "release"] as const)(
    "puts models with no known %s last in either direction",
    (key) => {
      expect(ids({ key, direction: "asc" })).toEqual(["cheap", "dear", "bare", "half-priced"])
      expect(ids({ key, direction: "desc" })).toEqual(["dear", "cheap", "bare", "half-priced"])
    }
  )

  it("sorts by name", () => {
    expect(ids({ key: "name", direction: "desc" })).toEqual([
      "half-priced",
      "dear",
      "cheap",
      "bare",
    ])
  })
})

it("cycles a header through ascending, descending and catalog order", () => {
  const up = nextSort(null, "price")
  expect(up).toEqual({ key: "price", direction: "asc" })
  const down = nextSort(up, "price")
  expect(down).toEqual({ key: "price", direction: "desc" })
  expect(nextSort(down, "price")).toBeNull()
  expect(nextSort(down, "name")).toEqual({ key: "name", direction: "asc" })
})
