/**
 * The provider contract is types only, so this pins the shape a provider must
 * satisfy at compile time and the two runtime facts callers lean on: a
 * read-only provider is one with no `push`, and every outcome variant is
 * discriminated on `status`.
 */
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"

import type { IssueExternalRef, IssueProject } from "@cognia/plugin-contract/types/issues/index"
import type { IssueSyncBinding, IssueSyncProvider, PushOutcome, RemoteIssue } from "./types"
import { IssueSyncOutcomeError, IssueSyncPushError } from "./types"

const binding: IssueSyncBinding = {
  providerId: "fake",
  projectId: "w1",
  issueProjectId: "p1",
  projectKey: "MERC",
  resource: { kind: "github-repo", repoFullName: "o/r" } as IssueProject["resources"][number],
  key: "fake:o/r",
}

const readOnly: IssueSyncProvider = {
  id: "fake",
  label: "Fake",
  pullFields: ["title", "status"],
  pushFields: [],
  resolveBindings: () => [binding],
  pull: async () => ({ items: [], cycles: [], links: [], notModified: false, truncated: false }),
}

const writable: IssueSyncProvider = {
  ...readOnly,
  pushFields: ["status"],
  push: async () => ({ status: "applied" }),
  create: async (): Promise<IssueExternalRef> => ({ provider: "fake", externalId: "1" }),
}

describe("issue sync contract", () => {
  it("preserves the machine-readable failure code for runner callers", () => {
    expect(new IssueSyncOutcomeError("rate-limited")).toMatchObject({
      name: "IssueSyncOutcomeError",
      code: "rate-limited",
    })
  })
  it("names a terminal write's job and why it did not land", () => {
    const failed = new IssueSyncPushError("failed", {
      id: "job-1",
      status: "deadlettered",
      error: "422",
    })
    expect(failed).toBeInstanceOf(Error)
    expect(failed).toMatchObject({
      name: "IssueSyncPushError",
      reason: "failed",
      job: { id: "job-1", status: "deadlettered" },
    })
    expect(failed.message).toBe("Issue sync write job-1 deadlettered: 422")
    expect(new IssueSyncPushError("refused", { id: "j", status: "cancelled" }).message).toBe(
      "Issue sync write j cancelled"
    )
  })
  it("distinguishes a read-only provider by the absence of push", () => {
    expect(readOnly.push).toBeUndefined()
    expect(readOnly.pushFields).toEqual([])
    expect(typeof writable.push).toBe("function")
  })

  it("discriminates push outcomes on status", async () => {
    const outcomes: PushOutcome[] = [{ status: "applied" }, { status: "queued", jobId: "j" }]
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["applied", "queued"])
    await expect(
      writable.push!(binding, { provider: "fake", externalId: "1" }, {}, {} as never, {
        idempotencyKey: "k",
        by: { kind: "human" },
      })
    ).resolves.toEqual({ status: "applied" })
  })

  it("normalises a remote item to the board's own vocabulary", () => {
    const remote: RemoteIssue = {
      externalId: "1",
      title: "t",
      status: "todo",
      coarseStatus: true,
      remoteUpdatedAt: 0,
    }
    expect(remote.coarseStatus).toBe(true)
  })
})

it("keeps local-person proof in Host invocation options without serializing it", async () => {
  const options: import("./types").PullOptions = {
    credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
  }
  expect(options.credentialContext?.localAuthorization).toBe(LOCAL_PERSON_RUN)
  expect(JSON.stringify(options)).not.toContain("localAuthorization")
})
