const mockCreateTwinJob = jest.fn()

jest.mock("@/lib/db/twin-jobs", () => ({
  createTwinJob: (...args: unknown[]) => mockCreateTwinJob(...args),
}))

import { enqueueIngestJob } from "./enqueue"

describe("enqueueIngestJob", () => {
  beforeEach(() => {
    mockCreateTwinJob.mockReset()
  })

  it("forces kind=ingest and forwards the draft to createTwinJob", async () => {
    const created = { id: "twj_1", twinId: "twin_1", kind: "ingest", sourceIds: ["src_1"] }
    mockCreateTwinJob.mockResolvedValue(created)

    const result = await enqueueIngestJob({ twinId: "twin_1", sourceIds: ["src_1"] })

    expect(mockCreateTwinJob).toHaveBeenCalledWith({
      twinId: "twin_1",
      sourceIds: ["src_1"],
      kind: "ingest",
    })
    expect(result).toBe(created)
  })
})
