/** @jest-environment node */

import type { EvalProject } from "@cognia/eval-core"
import { checkCliDocument, checkCliEvalPreflight } from "./preflight"

const project = (): EvalProject => ({
  id: "p",
  name: "CLI",
  mode: "model",
  dataset: {
    datasetId: "d",
    version: 1,
    digest: "sha256:d",
    caseIds: ["c"],
    holdoutCaseIds: [],
    requiredModalities: ["text"],
  },
  variants: ["a", "b"].map((id) => ({
    id,
    name: id,
    kind: "model" as const,
    providerId: `provider-${id}`,
    modelId: `model-${id}`,
    runtimeTarget: "web" as const,
    isLocal: false,
    price: { currency: "USD", inputPerMillion: 1, outputPerMillion: 1 },
    capabilities: ["text" as const],
    available: true,
    credentialReady: true,
  })),
  decisionPolicy: {
    formal: false,
    // A project with no weighted dimension cannot decide anything, and shared
    // preflight refuses it. This fixture used to carry an empty list, so every
    // case here reported a decision-policy failure and the credential and disk
    // assertions were reading an already-blocked result.
    dimensions: [{ metric: "quality", direction: "maximize", weight: 1 }],
    constraints: [],
    confidenceLevel: 0.95,
    minimumEffectiveCases: 30,
  },
  budget: { currency: "USD", hardCap: 1, confirmed: true },
  judgePolicy: {
    enabled: false,
    calibrated: false,
    anchorCount: 0,
    kappa: 0,
    accuracy: 0,
  },
  privacyPolicy: { cloudPiiMode: "redact", mediaClearance: "local-only" },
  retentionDays: 90,
  createdAt: 1,
  updatedAt: 1,
})

describe("CLI evaluation preflight", () => {
  it.each([
    { history: {} },
    { history: [{ role: "system", content: "unsupported" }] },
    { history: [{ role: "user", content: 42 }] },
    { contentParts: [{ type: "text" }] },
    { contentParts: [{ type: "other", text: "unsupported" }] },
  ])("rejects malformed input on a later case before planning succeeds: %j", async (fields) => {
    const p = project()
    p.variants.forEach((variant) => {
      variant.isLocal = true
    })
    p.dataset.caseIds.push("later")
    const { result } = await checkCliDocument(p, "project.json", [
      { id: "c", input: "start" },
      { id: "later", input: "question", ...fields },
    ])
    expect(result.ok).toBe(false)
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "CASE_PLAN_INVALID" }))
  })
  it("exposes unavailable review protocols before requesting model calls", async () => {
    const p = project()
    p.judgePolicy.enabled = true
    const { result } = await checkCliEvalPreflight(p, "project.json")
    expect(result.ok).toBe(false)
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: "RUNTIME_UNAVAILABLE",
        message: expect.stringContaining("Eval Lab"),
      })
    )
  })
  it("checks provider credentials and filesystem capacity", async () => {
    const result = await checkCliEvalPreflight(project(), "/tmp/project.json", {
      env: {
        NODE_ENV: "test",
        COGNIA_PROVIDER_A_API_KEY: "a",
        COGNIA_PROVIDER_B_API_KEY: "b",
      },
      statfs: async () => ({ bavail: BigInt(1_000_000), bsize: BigInt(4096) }),
      now: () => 10,
    })

    expect(result.result.ok).toBe(true)
    expect(result.environmentCompatibility.storage.status).toBe("available")
  })

  it("blocks a cloud variant when its CLI credential is absent", async () => {
    const result = await checkCliEvalPreflight(project(), "/tmp/project.json", {
      env: { NODE_ENV: "test", COGNIA_PROVIDER_A_API_KEY: "a" },
      statfs: async () => ({ bavail: BigInt(1_000_000), bsize: BigInt(4096) }),
      now: () => 10,
    })

    expect(result.result.issues).toContainEqual(
      expect.objectContaining({ code: "CREDENTIAL_MISSING", variantId: "b" })
    )
  })

  it("blocks when the checkpoint filesystem cannot reserve artifacts", async () => {
    const result = await checkCliEvalPreflight(project(), "/tmp/project.json", {
      env: {
        NODE_ENV: "test",
        COGNIA_PROVIDER_A_API_KEY: "a",
        COGNIA_PROVIDER_B_API_KEY: "b",
      },
      statfs: async () => ({ bavail: BigInt(1), bsize: BigInt(1) }),
      now: () => 10,
    })

    expect(result.result.issues).toContainEqual(
      expect.objectContaining({ code: "DISK_QUOTA_INSUFFICIENT" })
    )
  })
})
