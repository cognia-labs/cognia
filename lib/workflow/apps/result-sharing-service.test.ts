jest.mock("@/lib/db/workflow-apps", () => ({ resolvePublishedWorkflowApp: jest.fn() }))
jest.mock("@/lib/db/shared-links", () => ({ getSharedLinkByCode: jest.fn() }))
const mockDbWorkflowRunsGet = jest.fn()
const mockDbWorkflowInvocationsGet = jest.fn()
const mockDbWorkflowInvocationsByRunId = jest.fn()
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    workflowRuns: { get: (...args: unknown[]) => mockDbWorkflowRunsGet(...args) },
    workflowInvocations: {
      get: (...args: unknown[]) => mockDbWorkflowInvocationsGet(...args),
      where: () => ({
        equals: () => ({
          first: (...args: unknown[]) => mockDbWorkflowInvocationsByRunId(...args),
        }),
      }),
    },
  }),
}))
const mockWorkflowWriteAuthority = jest.fn(() => "local" as "local" | "host")
jest.mock("@/lib/workflow/remote/write-authority", () => ({
  workflowWriteAuthority: () => mockWorkflowWriteAuthority(),
}))
const mockJudgePlacedWorkflowAppRunDisclosure = jest.fn()
jest.mock("./app-run-placement", () => ({
  judgePlacedWorkflowAppRunDisclosure: (...args: unknown[]) =>
    mockJudgePlacedWorkflowAppRunDisclosure(...args),
}))
jest.mock("@/lib/share/client", () => ({
  ShareNotConfiguredError: class ShareNotConfiguredError extends Error {},
  SharePayloadTooLargeError: class SharePayloadTooLargeError extends Error {},
  ShareRequestError: class ShareRequestError extends Error {},
  createShareLink: jest.fn(),
  revokeShareLink: jest.fn(),
}))
jest.mock("./app-api-service", () => ({
  getWorkflowAppRun: jest.fn(),
  judgeWorkflowAppRunDisclosure: jest.fn(),
}))
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  assertPersonalSink: jest.fn(),
}))

import { getSharedLinkByCode } from "@/lib/db/shared-links"
import { resolvePublishedWorkflowApp } from "@/lib/db/workflow-apps"
import { createShareLink, revokeShareLink } from "@/lib/share/client"
import { getWorkflowAppRun, judgeWorkflowAppRunDisclosure } from "./app-api-service"
import {
  assertWorkflowRunPublicShareAllowed,
  createWorkflowResultShare,
  revokeWorkflowResultShare,
} from "./result-sharing-service"
import { ShareNotConfiguredError } from "@/lib/share/client"
import { assertPersonalSink, PersonalSinkWithheldError } from "@/lib/execution/personal-sink"

const actor = {
  authenticated: false,
  externalSubjectKey: "anonymous:one",
  legalConsentGranted: true,
}

const resolved = {
  app: { id: "app-1", slug: "review", kind: "workflow" },
  release: {
    id: "release-1",
    snapshot: {
      access: { mode: "anonymous", oidcGroupIds: [] },
      embed: { enabled: false, allowedOrigins: [] },
      legal: { requireConsent: false },
      localized: { en: { title: "Review" } },
      resultSharing: { enabled: true, defaultTtlSeconds: 3_600 },
    },
  },
}

beforeEach(() => {
  jest.resetAllMocks()
  mockWorkflowWriteAuthority.mockReturnValue("local")
  mockDbWorkflowRunsGet.mockResolvedValue({ id: "run-1", workflowId: "wf-1" })
  mockDbWorkflowInvocationsGet.mockResolvedValue(undefined)
  mockDbWorkflowInvocationsByRunId.mockResolvedValue(undefined)
  jest.mocked(resolvePublishedWorkflowApp).mockResolvedValue(resolved as never)
  jest.mocked(getWorkflowAppRun).mockResolvedValue({ runId: "run-1", status: "succeeded" } as never)
  jest.mocked(createShareLink).mockResolvedValue({
    code: "share-1",
    url: "https://share.example/view#key",
    expiresAt: 4_600_000,
  })
})

it("creates an encrypted, expiring share only for an owned app run", async () => {
  await expect(
    createWorkflowResultShare({
      accountId: "account-1",
      appSlug: "review",
      runId: "run-1",
      actor,
    })
  ).resolves.toMatchObject({ code: "share-1" })
  expect(getWorkflowAppRun).toHaveBeenCalledWith(expect.objectContaining({ runId: "run-1", actor }))
  expect(assertPersonalSink).toHaveBeenCalledWith(
    { executionRunId: "execution:workflow:run-1" },
    { kind: "unknown", label: "public workflow result" },
    expect.stringContaining('"runId":"run-1"'),
    { kind: "public-share", workflowRunId: "run-1" }
  )
  expect(createShareLink).toHaveBeenCalledWith(
    expect.objectContaining({
      ttlSeconds: 3_600,
      ownerScope: expect.stringMatching(/^workflow-result:app-1:[0-9a-f]{64}$/),
      payload: expect.objectContaining({ kind: "workflow-result", encoding: "utf8" }),
    })
  )
})

it("withholds a personal workflow result before creating a public link", async () => {
  jest.mocked(assertPersonalSink).mockRejectedValueOnce(new Error("personal content withheld"))
  await expect(
    createWorkflowResultShare({ accountId: "account-1", appSlug: "review", runId: "run-1", actor })
  ).rejects.toThrow("personal content withheld")
  expect(createShareLink).not.toHaveBeenCalled()
})

it("rejects disabled or unbounded result sharing", async () => {
  jest.mocked(resolvePublishedWorkflowApp).mockResolvedValue({
    ...resolved,
    release: {
      ...resolved.release,
      snapshot: { ...resolved.release.snapshot, resultSharing: { enabled: false } },
    },
  } as never)
  await expect(
    createWorkflowResultShare({
      accountId: "account-1",
      appSlug: "review",
      runId: "run-1",
      actor,
    })
  ).rejects.toMatchObject({ code: "result_sharing_disabled" })

  jest.mocked(resolvePublishedWorkflowApp).mockResolvedValue(resolved as never)
  await expect(
    createWorkflowResultShare({
      accountId: "account-1",
      appSlug: "review",
      runId: "run-1",
      actor,
      ttlSeconds: 31 * 24 * 60 * 60,
    })
  ).rejects.toMatchObject({ code: "invalid_share_ttl" })
})

it("revokes only a result link owned by the same app subject", async () => {
  await createWorkflowResultShare({
    accountId: "account-1",
    appSlug: "review",
    runId: "run-1",
    actor,
  })
  const created = jest.mocked(createShareLink).mock.calls[0]![0]
  jest.mocked(getSharedLinkByCode).mockResolvedValue({
    code: "share-1",
    kind: "workflow-result",
    ownerScope: created.ownerScope,
  } as never)
  await revokeWorkflowResultShare({
    accountId: "account-1",
    appSlug: "review",
    code: "share-1",
    actor,
  })
  expect(revokeShareLink).toHaveBeenCalledWith("share-1")

  jest.mocked(getSharedLinkByCode).mockResolvedValue({
    code: "share-1",
    kind: "workflow-result",
    ownerScope: "workflow-result:other:subject",
  } as never)
  await expect(
    revokeWorkflowResultShare({
      accountId: "account-1",
      appSlug: "review",
      code: "share-1",
      actor,
    })
  ).rejects.toMatchObject({ code: "share_not_found" })
})

it("normalizes share infrastructure failures without leaking configuration", async () => {
  jest.mocked(createShareLink).mockRejectedValue(new ShareNotConfiguredError())
  await expect(
    createWorkflowResultShare({
      accountId: "account-1",
      appSlug: "review",
      runId: "run-1",
      actor,
    })
  ).rejects.toMatchObject({
    code: "share_service_unavailable",
    message: "The result sharing service is unavailable",
  })
})

it("lets the Host that ran a placed run judge its public share, not the local sink (WF-13)", async () => {
  jest.mocked(judgeWorkflowAppRunDisclosure).mockResolvedValue({ outcome: "allow" })
  await expect(
    createWorkflowResultShare({ accountId: "account-1", appSlug: "review", runId: "run-1", actor })
  ).resolves.toMatchObject({ code: "share-1" })
  expect(judgeWorkflowAppRunDisclosure).toHaveBeenCalledWith(
    expect.objectContaining({
      runId: "run-1",
      actor,
      label: "public workflow result",
      payload: expect.stringContaining('"runId":"run-1"'),
    })
  )
  expect(assertPersonalSink).not.toHaveBeenCalled()
})

it("withholds a placed run's result when its Host withholds it", async () => {
  jest
    .mocked(judgeWorkflowAppRunDisclosure)
    .mockResolvedValue({ outcome: "withhold", reason: "disclosure-mismatch", persons: [] })
  await expect(
    createWorkflowResultShare({ accountId: "account-1", appSlug: "review", runId: "run-1", actor })
  ).rejects.toBeInstanceOf(PersonalSinkWithheldError)
  expect(createShareLink).not.toHaveBeenCalled()
})

describe("assertWorkflowRunPublicShareAllowed (#5)", () => {
  it("refuses public sharing on paired companions whose runs belong to a remote Host", async () => {
    mockWorkflowWriteAuthority.mockReturnValue("host")
    await expect(
      assertWorkflowRunPublicShareAllowed({ id: "run-1", workflowId: "wf-1" }, "{}")
    ).rejects.toBeInstanceOf(PersonalSinkWithheldError)
    expect(assertPersonalSink).not.toHaveBeenCalled()
  })

  it("refuses when the run is missing from the active account or fails invocation ownership", async () => {
    mockDbWorkflowRunsGet.mockResolvedValueOnce(undefined)
    await expect(
      assertWorkflowRunPublicShareAllowed({ id: "run-foreign", workflowId: "wf-1" }, "{}")
    ).rejects.toBeInstanceOf(PersonalSinkWithheldError)

    mockDbWorkflowInvocationsGet.mockResolvedValueOnce(undefined)
    await expect(
      assertWorkflowRunPublicShareAllowed(
        {
          id: "run-1",
          workflowId: "wf-1",
          executionBinding: { invocationId: "inv-missing" } as never,
        },
        "{}"
      )
    ).rejects.toBeInstanceOf(PersonalSinkWithheldError)
  })

  it("delegates placed runs to the executing Host disclosure verdict", async () => {
    const placedInvocation = {
      id: "inv-1",
      runId: "run-1",
      placement: { hostRef: "host-b", state: "settled", remoteRunId: "remote-1" },
    }
    mockDbWorkflowInvocationsByRunId.mockResolvedValueOnce(placedInvocation)
    mockJudgePlacedWorkflowAppRunDisclosure.mockResolvedValueOnce({
      outcome: "withhold",
      reason: "host personal taint",
      persons: [],
    })

    await expect(
      assertWorkflowRunPublicShareAllowed({ id: "run-1", workflowId: "wf-1" }, '{"step":1}')
    ).rejects.toBeInstanceOf(PersonalSinkWithheldError)
    expect(mockJudgePlacedWorkflowAppRunDisclosure).toHaveBeenCalledWith(placedInvocation, {
      payload: '{"step":1}',
      label: "public workflow interactive page",
    })
    expect(assertPersonalSink).not.toHaveBeenCalled()
  })

  it("checks local personal sink for owned local workflow runs", async () => {
    await expect(
      assertWorkflowRunPublicShareAllowed({ id: "run-1", workflowId: "wf-1" }, '{"ok":true}')
    ).resolves.toBeUndefined()
    expect(assertPersonalSink).toHaveBeenCalledWith(
      { executionRunId: expect.stringContaining("run-1") },
      { kind: "unknown", label: "public workflow interactive page" },
      '{"ok":true}',
      { kind: "public-share", workflowRunId: "run-1" }
    )
  })
})
