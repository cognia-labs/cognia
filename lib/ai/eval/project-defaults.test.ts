import { runProjectPreflight } from "@cognia/eval-core"
import {
  DEFAULT_EVAL_BUDGET_USD,
  DEFAULT_EVAL_DECISION_POLICY,
  DEFAULT_EVAL_PRIVACY_POLICY,
  DEFAULT_EVAL_RETENTION_DAYS,
  initialEvalVariant,
} from "./project-defaults"

it("starts a project with weighted dimensions, a quality floor and redacted cloud text", () => {
  const weights = DEFAULT_EVAL_DECISION_POLICY.dimensions.reduce(
    (sum, item) => sum + item.weight,
    0
  )
  expect(weights).toBeCloseTo(1)
  expect(DEFAULT_EVAL_DECISION_POLICY.constraints).toEqual([
    { metric: "quality", operator: "gte", value: 0.8 },
  ])
  expect(DEFAULT_EVAL_PRIVACY_POLICY).toEqual({
    cloudPiiMode: "redact",
    mediaClearance: "local-only",
  })
  expect(DEFAULT_EVAL_BUDGET_USD).toBeGreaterThan(0)
  expect(DEFAULT_EVAL_RETENTION_DAYS).toBe(90)
})

it("starts a variant with nothing chosen, which preflight does not count as ready", () => {
  const variant = initialEvalVariant("v1", "A")
  expect(variant).toMatchObject({ id: "v1", name: "A", kind: "model", providerId: "", modelId: "" })
  expect(variant.available).toBe(false)
  const result = runProjectPreflight({
    id: "p",
    name: "p",
    mode: "model",
    dataset: {
      datasetId: "d",
      version: 1,
      digest: "x",
      caseIds: ["c"],
      holdoutCaseIds: [],
      requiredModalities: ["text"],
    },
    variants: [variant],
    decisionPolicy: { ...DEFAULT_EVAL_DECISION_POLICY, formal: false },
    budget: { currency: "USD", hardCap: DEFAULT_EVAL_BUDGET_USD, confirmed: true },
    judgePolicy: {
      enabled: false,
      calibrated: false,
      anchorCount: 0,
      kappa: 0,
      accuracy: 0,
    },
    privacyPolicy: DEFAULT_EVAL_PRIVACY_POLICY,
    retentionDays: DEFAULT_EVAL_RETENTION_DAYS,
    createdAt: 0,
    updatedAt: 0,
  })
  expect(result.compatibleVariantIds).not.toContain("v1")
})
