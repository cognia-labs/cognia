// eval's `prompt-evaluation` port (`types/modules/ports/prompt-evaluation.ts`):
// the Prompt Center slot comparison launcher and the evidence of the
// evaluations that scored a text.

import type { PromptEvaluationPort } from "@/types/modules/ports/prompt-evaluation"
import { PromptEvaluationEvidence } from "@/components/eval/prompt-evaluation/prompt-evaluation-evidence"
import { PromptEvaluationLauncher } from "@/components/eval/prompt-evaluation/prompt-evaluation-launcher"

export const port: PromptEvaluationPort = {
  Launcher: PromptEvaluationLauncher,
  Evidence: PromptEvaluationEvidence,
}
