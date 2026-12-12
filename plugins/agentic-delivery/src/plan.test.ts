import { createFakeHost, issueFixture } from "./delivery.test-helpers"
import { draftPlan, engineBrief, parsePlan, planPrompt, planRecord } from "./plan"

it("gives the planner the issue, the project and what people said", () => {
  const prompt = planPrompt({
    issue: issueFixture(),
    project: { description: "A file sync app" } as never,
    notes: [
      { source: "clarification", text: "Uploads only", at: 1 },
      { source: "plan", text: "  ", at: 2 },
    ],
    previous: {
      revision: 1,
      digest: "d",
      inputDigest: "i",
      summary: "Old",
      steps: ["one"],
      risks: [],
      draftedAt: 0,
    },
  })
  expect(prompt).toContain("Issue MERC-12: Add retries to the uploader")
  expect(prompt).toContain("Project context:\nA file sync app")
  expect(prompt).toContain("- (clarification) Uploads only")
  expect(prompt).not.toContain("(plan)")
  expect(prompt).toContain("previous plan (revision 1)")
})

it("bounds the agent's answer and refuses an empty one", () => {
  const long = "x".repeat(3_000)
  const plan = parsePlan({
    summary: long,
    steps: ["a", 3, " ", ...Array(30).fill("b")],
    risks: "none",
  })
  expect(plan.summary).toHaveLength(2_000)
  expect(plan.steps).toHaveLength(20)
  expect(plan.steps[0]).toBe("a")
  expect(plan.risks).toEqual([])
  expect(() => parsePlan({ summary: "s", steps: [] })).toThrow(/no usable plan/)
  expect(() => parsePlan(null)).toThrow(/no usable plan/)
})

it("drafts text-only, as the assignee when it is an agent", async () => {
  const host = createFakeHost()
  const draft = await draftPlan(host.context, { issue: issueFixture(), project: null, notes: [] })
  expect(draft.steps).toHaveLength(3)
  const [, options] = host.agent.run.mock.calls[0] as unknown as [string, Record<string, unknown>]
  expect(options).toMatchObject({ characterId: "agent-1", outputFormat: { type: "json_schema" } })
  expect(options).not.toHaveProperty("toolsEnabled")

  host.agent.run.mockClear()
  await draftPlan(host.context, {
    issue: issueFixture({ assignee: { kind: "team", id: "t" } }),
    project: null,
    notes: [],
  })
  const [, teamOptions] = host.agent.run.mock.calls[0] as unknown as [
    string,
    Record<string, unknown>,
  ]
  expect(teamOptions).not.toHaveProperty("characterId")
})

it("surfaces a plan the host could not parse", async () => {
  const host = createFakeHost()
  host.agent.run.mockResolvedValueOnce({
    text: "",
    parseError: "bad json",
    channel: "text",
    toolsAvailable: false,
    agentId: "a",
  } as never)
  await expect(
    draftPlan(host.context, { issue: issueFixture(), project: null, notes: [] })
  ).rejects.toThrow(/bad json/)
})

it("binds the digest to the revision and the text, and keeps the inputs it was drafted for", () => {
  const draft = { summary: "s", steps: ["a"], risks: [] }
  const first = planRecord(draft, 1, 5, "inputs-1")
  expect(first).toMatchObject({ revision: 1, draftedAt: 5, inputDigest: "inputs-1" })
  expect(planRecord(draft, 2, 5, "inputs-1").digest).not.toBe(first.digest)
})

it("briefs the engine with the approved plan and every note", () => {
  const brief = engineBrief(
    {
      revision: 1,
      digest: "d",
      inputDigest: "i",
      summary: "Retry uploads",
      steps: ["Add a helper"],
      risks: [],
      draftedAt: 0,
    },
    [{ source: "verify", text: "Check ts failed", at: 3 }]
  )
  expect(brief).toContain("Approved plan:\nRetry uploads\n1. Add a helper")
  expect(brief).toContain("- (verify) Check ts failed")
  expect(brief).toContain("Leave the change in the working tree")
})
