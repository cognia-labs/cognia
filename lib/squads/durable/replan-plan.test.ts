import { continueDecision, type ReplanDecision } from "../gates/replan-schema"
import { planReplanAdditions, replanDecisionSchemaFor, type ReplanScope } from "./replan-plan"

const scope = (over: Partial<ReplanScope> = {}): ReplanScope => ({
  tasks: [
    { id: "t1", title: "Research" },
    { id: "t2", title: "Draft" },
    { id: "t3", title: "Draft" },
  ],
  isFinished: (id) => id === "t0",
  members: [
    { id: "w1", name: "Ada" },
    { id: "w2", name: "Bo" },
    { id: "w3", name: "Bo" },
  ],
  canAddTasks: true,
  canRecruit: true,
  maxInjected: 3,
  ...over,
})

type NewTask = Partial<ReplanDecision["newTasks"][number]>
const inject = (tasks: NewTask[], over: Partial<ReplanDecision> = {}): ReplanDecision => ({
  ...continueDecision("r"),
  action: "inject",
  newTasks: tasks.map((task, index) => ({
    title: `N${index}`,
    description: "d",
    dependsOn: [],
    ...task,
  })),
  ...over,
})
const issues = (decision: ReplanDecision, over?: Partial<ReplanScope>) => {
  const result = planReplanAdditions(decision, scope(over))
  return result.ok ? [] : result.issues
}

describe("planReplanAdditions", () => {
  it("adds nothing for a decision that proposes nothing", () => {
    expect(planReplanAdditions(continueDecision(), scope())).toEqual({
      ok: true,
      additions: { members: [], tasks: [] },
    })
  })

  it("resolves ids, titles, earlier tasks and proposed ones, prerequisites first", () => {
    const result = planReplanAdditions(
      inject([
        { title: "Last", dependsOn: ["Middle", "t0"] },
        { title: "Middle", dependsOn: [" First "] },
        { title: "First", dependsOn: ["Research", "t2"] },
      ]),
      scope()
    )
    if (!result.ok) throw new Error(result.issues.join())
    expect(
      result.additions.tasks.map(({ task, dependencies }) => [task.title, dependencies])
    ).toEqual([
      ["First", [{ id: "t1" }, { id: "t2" }]],
      ["Middle", [{ proposed: 0 }]],
      ["Last", [{ proposed: 1 }, { id: "t0" }]],
    ])
  })

  it("resolves an assignee by id, by name, and by the name of a new member", () => {
    const result = planReplanAdditions(
      inject([{ assignedTo: "w2" }, { assignedTo: "Ada" }, { assignedTo: "Sec" }, {}], {
        newMembers: [{ name: "Sec" }],
      }),
      scope({ maxInjected: 4 })
    )
    if (!result.ok) throw new Error(result.issues.join())
    expect(result.additions.tasks.map((task) => task.assignee)).toEqual([
      { id: "w2" },
      { id: "w1" },
      { proposed: 0 },
      undefined,
    ])
  })

  it.each([
    ["an unknown dependency", inject([{ dependsOn: ["ghost"] }]), "no task of this run"],
    ["a title two tasks share", inject([{ dependsOn: ["Draft"] }]), "several tasks"],
    ["an unknown assignee", inject([{ assignedTo: "ghost" }]), "not a member"],
    ["a name two members share", inject([{ assignedTo: "Bo" }]), "several members"],
    [
      "a new member called like an existing one",
      inject([{ assignedTo: "Ada" }], { newMembers: [{ name: "Ada" }] }),
      "several members",
    ],
    ["a cycle", inject([{ dependsOn: ["N1"] }, { dependsOn: ["N0"] }]), "wait on each other"],
    ["a task that waits for itself", inject([{ dependsOn: ["N0"] }]), "wait on each other"],
    ["too many tasks", inject([{}, {}, {}, {}]), "at most 3"],
    ["tasks alongside another action", inject([{}], { action: "finish" }), 'not with "finish"'],
  ])("refuses %s", (_name, decision, why) => {
    expect(issues(decision).join()).toContain(why)
  })

  it("refuses what the run has no way to create", () => {
    expect(issues(inject([{}]), { canAddTasks: false })).toEqual(["this run cannot add tasks"])
    expect(issues(inject([], { newMembers: [{ name: "Sec" }] }), { canRecruit: false })).toEqual([
      "this run cannot recruit members",
    ])
  })
})

it("replanDecisionSchemaFor reports each issue the lead has to fix", () => {
  const parsed = replanDecisionSchemaFor(scope()).safeParse(
    inject([{ dependsOn: ["ghost"], assignedTo: "nobody" }])
  )
  expect(parsed.error?.issues.map((issue) => issue.message)).toEqual([
    expect.stringContaining('"ghost"'),
    expect.stringContaining('"nobody"'),
  ])
  expect(replanDecisionSchemaFor(scope()).safeParse(continueDecision()).success).toBe(true)
})
