import {
  buildEvalDecisionEvidence,
  type EvalEvidenceInput,
  type EvalEvidenceManifest,
} from "@cognia/eval-core"

self.onmessage = ({
  data,
}: MessageEvent<{ manifest: EvalEvidenceManifest; input: EvalEvidenceInput }>) => {
  self.postMessage(buildEvalDecisionEvidence(data.manifest, data.input))
}
