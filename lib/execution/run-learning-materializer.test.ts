/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { getDb } from "@/lib/db/schema"
import { putRunRetrospectiveBundle } from "@/lib/db/run-retrospectives"
import {
  compareProjectEnvironmentVersions,
  createProjectEnvironmentVersion,
  getProjectEnvironmentVersion,
} from "@/lib/db/project-environments"
import {
  applyRunLearningProposalEffect,
  approveRunLearningProposal,
  rejectRunLearningProposal,
  retryRunLearningProposal,
} from "./run-learning-materializer"

async function seed(proposalId: string) {
  await putRunRetrospectiveBundle({
    retrospective: {
      id: `retro-${proposalId}`,
      runId: "run-1",
      runKey: `run-1:${proposalId}`,
      analysisVersion: 1,
      status: "pending_review",
      issueTimeline: [],
      contentHash: "a".repeat(64),
      createdAt: 1,
      updatedAt: 1,
    },
    proposals: [
      {
        id: proposalId,
        retrospectiveId: `retro-${proposalId}`,
        runId: "run-1",
        targetKind: "memory-candidate",
        title: "Sensitive proposal title",
        after: "Sensitive proposal body",
        status: "pending",
        evidenceRefs: [{ namespace: "cognia", type: "run-event", id: "event-1" }],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  })
}

describe("run learning materializer", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  beforeEach(restoreDb)

  it("records content-free approval governance and an idempotent effect", async () => {
    await seed("proposal-apply")
    const apply = jest.fn(async () => ({
      namespace: "cognia",
      type: "memory",
      id: "memory-1",
    }))

    const applied = await approveRunLearningProposal("proposal-apply", { apply, now: () => 10 })
    expect(applied).toMatchObject({ status: "applied", effectRef: { id: "memory-1" } })
    const duplicate = await approveRunLearningProposal("proposal-apply", {
      apply,
      now: () => 20,
    })
    expect(duplicate).toEqual(applied)
    expect(apply).toHaveBeenCalledTimes(1)

    const decision = await getDb().governanceDecisions.get("run-learning:proposal-apply")
    expect(decision).toMatchObject({ kind: "human-approval", state: "executed" })
    expect(JSON.stringify(decision)).not.toContain("Sensitive proposal")
    expect(await getDb().governanceLineage.get("run-learning-effect:proposal-apply")).toMatchObject(
      {
        to: { id: "memory-1" },
        relation: "resulted-in",
      }
    )
  })

  it("keeps failed applications retryable without repeating approval", async () => {
    await seed("proposal-retry")
    const apply = jest
      .fn()
      .mockRejectedValueOnce(new Error("Failed for jane@example.com"))
      .mockResolvedValueOnce({ namespace: "cognia", type: "skill", id: "skill-1" })

    const failed = await approveRunLearningProposal("proposal-retry", { apply, now: () => 10 })
    expect(failed).toMatchObject({
      status: "apply_failed",
      applyError: expect.stringContaining("<EMAIL_001>"),
    })
    const applied = await retryRunLearningProposal("proposal-retry", { apply, now: () => 20 })
    expect(applied).toMatchObject({ status: "applied", effectRef: { id: "skill-1" } })
    expect(apply).toHaveBeenCalledTimes(2)
  })

  it("rejects without invoking an effect adapter", async () => {
    await seed("proposal-reject")
    const rejected = await rejectRunLearningProposal("proposal-reject", 10)
    expect(rejected.status).toBe("rejected")
  })

  it("keeps everything a proposal does not name on the environment version a proposal creates", async () => {
    const setupReuse = { enabled: true, inputs: ["pnpm-lock.yaml"], outputs: ["node_modules"] }
    const runtime = {
      target: { kind: "follow" as const },
      source: { kind: "auto" as const },
      updatedAt: 1,
    }
    const bootstrapAgent = {
      enabled: true,
      task: "Install the tools",
      model: "model-1",
      baseUrl: "https://models.example.com/v1",
      checks: [{ name: "ready", command: "true" }],
    }
    const base = await createProjectEnvironmentVersion(
      {
        id: "env-1",
        projectId: "project-1",
        name: "Node",
        isEnabled: true,
        setupScript: { default: "pnpm install" },
        actions: [],
        variables: {},
        keyringReferences: [{ variable: "COGNIA_BOOTSTRAP_API_KEY", keyringRef: "project:key" }],
        runtime,
        setupReuse,
        bootstrapAgent,
      },
      { requiredRuntimeCapabilities: [] },
      1
    )

    const effect = await applyRunLearningProposalEffect({
      id: "proposal-env",
      retrospectiveId: "retro-env",
      runId: "run-1",
      targetKind: "project-environment",
      targetId: base.id,
      title: "Use pnpm ci",
      after: JSON.stringify({ setupScript: { default: "pnpm ci" } }),
      status: "pending",
      evidenceRefs: [],
      createdAt: 1,
      updatedAt: 1,
    })

    const created = await getProjectEnvironmentVersion(effect.id)
    expect(created).toMatchObject({
      setupScript: { default: "pnpm ci" },
      runtime,
      setupReuse,
      bootstrapAgent,
    })
    // Nothing but what the proposal names differs.
    expect(compareProjectEnvironmentVersions(base, created!).map((entry) => entry.field)).toEqual([
      "setupScript",
    ])
  })
})
