// The `prompt-evaluation` capability port (ADR-0250 §14, ADR-0236): compare a
// Prompt Center slot's shipped, published and edited text on a dataset, and
// show the evaluations that scored a given text. The eval module provides it
// (`lib/eval/prompt-evaluation-port.ts`). The slot editor, which is kernel,
// draws these through the port rather than importing eval; with no provider
// it offers no comparison and shows no evidence.

import type { ComponentType, ReactNode } from "react"
import type { PromptDefinitionV1 } from "@cognia/plugin-contract/lib/prompts/types"

export type PromptEvaluationVersionKey = "shipped" | "published" | "draft"

/** One version of the slot's text, as the editor has it. */
export interface PromptEvaluationVersion {
  key: PromptEvaluationVersionKey
  body: string
  /** Why this version cannot be scored (the editor text fails validation), localized. */
  unavailableReason?: string
}

export interface PromptEvaluationLauncherProps {
  def: PromptDefinitionV1
  /** The slot's display title, localized: it names the runs or the project. */
  title: string
  /** The versions to compare, in display order. Identical texts are scored once. */
  versions: readonly PromptEvaluationVersion[]
  /** The control that opens the launcher. */
  trigger: ReactNode
}

export interface PromptEvaluationEvidenceProps {
  promptId: string
  /** The exact text whose evaluations to show. */
  body: string
  /** One summary line (a history row) instead of the full list. */
  compact?: boolean
}

export interface PromptEvaluationPort {
  /** The dialog that freezes the versions and starts the comparison. */
  Launcher: ComponentType<PromptEvaluationLauncherProps>
  /** The evaluations that scored exactly `body`; renders nothing when there are none. */
  Evidence: ComponentType<PromptEvaluationEvidenceProps>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "prompt-evaluation": PromptEvaluationPort
  }
}
