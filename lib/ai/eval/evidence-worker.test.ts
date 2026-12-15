/** @jest-environment jsdom */
import { buildEvalDecisionEvidence, type EvalEvidenceManifest } from "@cognia/eval-core"

it("returns the same seeded evidence as synchronous finalization", async () => {
  const manifest = {
    variants: [],
    randomSeed: 1,
    decisionPolicy: { dimensions: [] },
    judgePolicy: { enabled: false },
  } as unknown as EvalEvidenceManifest
  const input = { scores: [], samples: [] }
  const handler = self.onmessage
  const post = jest.spyOn(self, "postMessage").mockImplementation(() => {})
  try {
    await import("./evidence-worker")
    self.onmessage!(new MessageEvent("message", { data: { manifest, input } }))
    expect(post).toHaveBeenCalledWith(buildEvalDecisionEvidence(manifest, input))
  } finally {
    self.onmessage = handler
    post.mockRestore()
  }
})
