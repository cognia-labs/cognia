/**
 * The defaults a new Eval Lab project starts from: the workbench's own reset
 * state, and what a project generated elsewhere (a Prompt Center slot
 * comparison) is created with, so both open in the same shape.
 */

import type { EvalProject, EvalVariant } from "@cognia/eval-core"

export const DEFAULT_EVAL_DECISION_POLICY: EvalProject["decisionPolicy"] = {
  formal: true,
  dimensions: [
    { metric: "quality", direction: "maximize", weight: 0.55 },
    { metric: "reliability", direction: "maximize", weight: 0.2 },
    { metric: "cost", direction: "minimize", weight: 0.15 },
    { metric: "latency", direction: "minimize", weight: 0.1 },
  ],
  constraints: [{ metric: "quality", operator: "gte", value: 0.8 }],
  confidenceLevel: 0.95,
  minimumEffectiveCases: 30,
}

export const DEFAULT_EVAL_PRIVACY_POLICY: EvalProject["privacyPolicy"] = {
  cloudPiiMode: "redact",
  mediaClearance: "local-only",
}

/** Hard cost cap, USD. */
export const DEFAULT_EVAL_BUDGET_USD = 10

export const DEFAULT_EVAL_RETENTION_DAYS = 90

/** A model variant with nothing chosen yet. */
export function initialEvalVariant(id: string, name: string): EvalVariant {
  return {
    id,
    name,
    kind: "model",
    providerId: "",
    modelId: "",
    runtimeTarget: "web",
    isLocal: false,
    capabilities: ["text"],
    available: false,
    credentialReady: false,
  }
}
