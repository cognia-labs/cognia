/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  listOnlinePolicies,
  putOnlinePolicy,
  enqueueOnlineEval,
  readBudget,
  listObservationsForTrace,
} from "@/lib/db/eval-online"
import { createDataset, listCases } from "@/lib/db/eval-datasets"
import { insertSpan } from "@/lib/db/agent-traces"
import { drainOnlineEvalQueue } from "@/lib/ai/eval/online/worker"
import { OnlineEvalPanel } from "./online-eval-panel"
import { getCachedOnlineEvalPolicies } from "@/lib/ai/eval/online/policy-cache"
import { createEvalOnlineTransport } from "@/lib/logging/transports/eval-online-transport"
import EvalPage from "@/app/(app)/eval/page"
import { isEvalLabEnabled } from "@/lib/ai/eval/feature-flags"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }))
jest.mock("@/components/eval/eval-workspace", () => ({ EvalWorkspace: () => null }))
jest.mock("@/components/eval/eval-lab-workspace", () => ({ EvalLabWorkspace: () => null }))
jest.mock("@/lib/ai/eval/feature-flags", () => ({ isEvalLabEnabled: jest.fn(() => true) }))
const fixture = createDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
afterEach(fixture.restore)
afterAll(fixture.dispose)

it("saves and pauses a versioned policy, inspects a scored trace, and confirms a regression case", async () => {
  const dataset = await createDataset({ name: "Quality", capability: "chat" })
  render(<EvalPage />)
  fireEvent.click(screen.getByRole("button", { name: "title" }))
  fireEvent.change(await screen.findByLabelText("name"), { target: { value: "Trace checks" } })
  fireEvent.click(screen.getByRole("button", { name: "save" }))
  await screen.findByRole("button", { name: "pause" })
  const [p] = await listOnlinePolicies()
  expect(p.enabled).toBe(true)
  await act(async () => {
    await insertSpan({
      id: "root",
      traceId: "trace-1",
      spanId: "root",
      sessionId: "",
      projectId: "local",
      surface: "chat",
      operationName: "invoke_agent",
      providerName: "anthropic",
      status: "ok",
      inputPreview: "Read the guide",
      startTime: 1,
      endTime: 2,
    })
    await enqueueOnlineEval({
      id: "one",
      traceId: "trace-1",
      policyId: p.id,
      policyVersionId: p.versionId,
      now: Date.now(),
    })
    const result = await drainOnlineEvalQueue(20, { policies: () => [p] })
    expect(result.observations).toBe(2)
  })
  fireEvent.click(await screen.findByRole("button", { name: "trace-1" }))
  expect(await screen.findByDisplayValue("Read the guide")).toBeInTheDocument()
  expect(await listCases(dataset.id)).toEqual([])
  fireEvent.change(screen.getByLabelText("requirement"), { target: { value: "Getting started" } })
  fireEvent.click(screen.getByRole("button", { name: "confirm" }))
  await waitFor(async () =>
    expect(await listCases(dataset.id)).toMatchObject([
      {
        sourceTraceId: "trace-1",
        input: "Read the guide",
        reference: { expectedContains: ["Getting started"] },
      },
    ])
  )
  fireEvent.click(screen.getByRole("button", { name: "pause" }))
  await screen.findByRole("button", { name: "resume" })
  expect((await listOnlinePolicies())[0].enabled).toBe(false)
})

it("hides policy authoring on the legacy route", () => {
  jest.mocked(isEvalLabEnabled).mockReturnValueOnce(false)
  render(<EvalPage />)
  expect(screen.queryByRole("button", { name: "title" })).not.toBeInTheDocument()
})

it("enqueues a tagged trace after publication, renders the sampled verdict and settles the provider usage", async () => {
  render(<OnlineEvalPanel />)
  fireEvent.click(screen.getByRole("button", { name: "title" }))
  await screen.findByLabelText("name")
  fireEvent.click(screen.getByRole("checkbox", { name: "judge" }))
  for (const [name, value] of Object.entries({
    name: "Judge",
    workspace: "account",
    tags: "help,docs",
    providerId: "independent",
    modelId: "judge",
    rubric: "Names the component",
    rate: "1",
    preview: "which",
    cap: "2",
    inputPerMillion: "1",
    outputPerMillion: "3",
  })) {
    fireEvent.change(screen.getByLabelText(name), { target: { value } })
  }
  expect(screen.getByText("selected")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "save" }))
  await screen.findByRole("button", { name: "pause" })
  const [policy] = await listOnlinePolicies()
  expect(policy.judge).toMatchObject({ providerId: "independent", modelId: "judge" })
  const span = {
    id: "two",
    traceId: "which",
    spanId: "two",
    sessionId: "",
    projectId: "account",
    surface: "chat",
    operationName: "invoke_agent",
    providerName: "anthropic",
    requestModel: "subject",
    status: "ok",
    metadata: { tags: ["docs"] },
    inputPreview: "What is this?",
    outputPreview: "A component",
    startTime: 1,
    endTime: 2,
  } as const
  await act(async () => {
    await insertSpan(span)
    const enqueue = jest.fn(enqueueOnlineEval)
    createEvalOnlineTransport({
      loadPolicies: getCachedOnlineEvalPolicies,
      enqueue,
    }).observePersisted([span])
    expect(enqueue).toHaveBeenCalledTimes(1)
    await enqueue.mock.results[0].value
    const result = await drainOnlineEvalQueue(20, {
      resolveJudge: async () => ({
        complete: async (_prompt, options) => {
          options?.onUsage?.({
            inputTokens: 20,
            outputTokens: 10,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
          })
          return JSON.stringify({
            pass: true,
            reasoning: "Identified the component",
            confidence: 1,
          })
        },
      }),
    })
    expect(result).toMatchObject({ claimed: 1, evaluated: 1, observations: 3 })
  })
  expect(await readBudget(policy.id)).toMatchObject({
    spentUsd: 0.00005,
    reservedUsd: 0,
    judgedCount: 1,
    dispatchedCount: 1,
  })
  expect(await listObservationsForTrace("which")).toHaveLength(3)
  await act(async () => {
    await putOnlinePolicy({
      ...policy,
      versionId: "edited",
      judgeEvaluatorVersionIds: ["rubric@edited"],
      judge: { ...policy.judge!, modelId: "changed", rubric: "Changed criterion" },
    })
  })
  expect(
    (await listObservationsForTrace("which")).find((o) => o.score.status === "scored")
      ?.policySnapshot
  ).toMatchObject({
    versionId: policy.versionId,
    judge: { providerId: "independent", modelId: "judge", rubric: "Names the component" },
  })
  fireEvent.click(await screen.findByRole("button", { name: "which" }))
  expect(await screen.findByText("Identified the component")).toBeInTheDocument()
  expect(await screen.findByText("Names the component")).toBeInTheDocument()
})

it("escalates explicit negative feedback after a tagged chat missed routine sampling", async () => {
  render(<OnlineEvalPanel />)
  fireEvent.click(screen.getByRole("button", { name: "title" }))
  await screen.findByLabelText("name")
  fireEvent.click(screen.getByRole("checkbox", { name: "judge" }))
  for (const [name, value] of Object.entries({
    name: "Feedback",
    workspace: "account",
    tags: "surface:chat",
    providerId: "independent",
    modelId: "judge",
    rubric: "Answer the question",
    rate: "0",
    cap: "1",
    inputPerMillion: "1",
    outputPerMillion: "1",
  }))
    fireEvent.change(screen.getByLabelText(name), { target: { value } })
  fireEvent.click(screen.getByRole("button", { name: "save" }))
  await screen.findByRole("button", { name: "pause" })
  const span = {
    id: "feedback",
    traceId: "feedback",
    spanId: "feedback",
    sessionId: "s",
    projectId: "account",
    surface: "chat",
    operationName: "invoke_agent",
    providerName: "anthropic",
    requestModel: "subject",
    status: "ok",
    inputPreview: "question",
    outputPreview: "answer",
    startTime: 1,
    endTime: 2,
  } as const
  const complete = jest.fn(async () => '{"pass":true,"confidence":1}')
  const drain = () => drainOnlineEvalQueue(20, { resolveJudge: async () => ({ complete }) })
  await act(async () => {
    await insertSpan(span)
    const enqueue = jest.fn(enqueueOnlineEval)
    createEvalOnlineTransport({
      loadPolicies: getCachedOnlineEvalPolicies,
      enqueue,
    }).observePersisted([span])
    expect(enqueue).toHaveBeenCalledTimes(1)
    await enqueue.mock.results[0].value
    expect((await drain()).judgeDecisions).toEqual({ "skipped-not-sampled": 1 })
  })
  fireEvent.click(await screen.findByRole("button", { name: "feedback" }))
  fireEvent.click(await screen.findByRole("button", { name: "negativeFeedback" }))
  await screen.findByText("feedbackSaved")
  await act(async () => {
    await drain()
    await drain()
  })
  expect(complete).toHaveBeenCalledTimes(1)
  expect(await screen.findByText(/review/)).toBeInTheDocument()
})
