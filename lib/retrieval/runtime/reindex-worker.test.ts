jest.mock("../reindex", () => ({ startRetrievalReindexWorker: jest.fn(() => jest.fn()) }))

import { startRetrievalReindexWorker } from "../reindex"
import { start } from "./reindex-worker"

describe("the retrieval-reindex runtime", () => {
  it("starts the rebuild drain and hands back its stop function", async () => {
    const stop = await start()
    expect(startRetrievalReindexWorker).toHaveBeenCalledWith()
    expect(stop).toBe(jest.mocked(startRetrievalReindexWorker).mock.results[0].value)
  })
})
