import type {
  EvalEvidenceInput,
  EvalEvidenceManifest,
  buildEvalDecisionEvidence,
} from "@cognia/eval-core"

export function runEvidenceWorker(
  manifest: EvalEvidenceManifest,
  input: EvalEvidenceInput
): Promise<ReturnType<typeof buildEvalDecisionEvidence>> {
  const worker = new Worker(new URL("./evidence-worker.ts", import.meta.url), { type: "module" })
  return new Promise<ReturnType<typeof buildEvalDecisionEvidence>>((resolve, reject) => {
    worker.onmessage = (event) => resolve(event.data)
    worker.onerror = (event) => reject(new Error(event.message))
    worker.postMessage({ manifest, input })
  }).finally(() => worker.terminate())
}
