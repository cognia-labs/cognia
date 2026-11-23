jest.mock("@/components/eval/prompt-evaluation/prompt-evaluation-launcher", () => ({
  PromptEvaluationLauncher: function Launcher() {
    return null
  },
}))
jest.mock("@/components/eval/prompt-evaluation/prompt-evaluation-evidence", () => ({
  PromptEvaluationEvidence: function Evidence() {
    return null
  },
}))

import { PromptEvaluationEvidence } from "@/components/eval/prompt-evaluation/prompt-evaluation-evidence"
import { PromptEvaluationLauncher } from "@/components/eval/prompt-evaluation/prompt-evaluation-launcher"
import { port } from "./prompt-evaluation-port"

it("provides the slot comparison launcher and the evidence view", () => {
  expect(port.Launcher).toBe(PromptEvaluationLauncher)
  expect(port.Evidence).toBe(PromptEvaluationEvidence)
})
