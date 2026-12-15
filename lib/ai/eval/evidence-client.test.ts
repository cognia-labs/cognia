import { runEvidenceWorker } from "./evidence-client"
import type { EvalEvidenceManifest } from "@cognia/eval-core"

it.each([true, false])(
  "terminates the statistics worker after success or failure (%s)",
  async (success) => {
    const saved = globalThis.Worker
    const terminate = jest.fn()
    const postMessage = jest.fn(() => {
      if (success) worker.onmessage({ data: "evidence" })
      else worker.onerror({ message: "Worker failed" })
    })
    const worker = {
      terminate,
      postMessage,
      onmessage: (_event: unknown) => {},
      onerror: (_event: unknown) => {},
    }
    globalThis.Worker = jest.fn(() => worker) as unknown as typeof Worker
    try {
      const manifest = { randomSeed: 8 } as EvalEvidenceManifest
      const input = { scores: [], samples: [] }
      const result = runEvidenceWorker(manifest, input)
      if (success) await expect(result).resolves.toBe("evidence")
      else await expect(result).rejects.toThrow("Worker failed")
      expect(postMessage).toHaveBeenCalledWith({ manifest, input })
      expect(terminate).toHaveBeenCalledTimes(1)
    } finally {
      globalThis.Worker = saved
    }
  }
)
