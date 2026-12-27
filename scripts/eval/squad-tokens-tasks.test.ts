import { answerOf, solves, TASK_KINDS, TASKS_PER_KIND, tokenTasks } from "./squad-tokens-tasks"

const tasks = tokenTasks()

it("makes the same forty tasks every time, ten of each kind", () => {
  expect(tokenTasks()).toEqual(tasks)
  expect(tokenTasks(1)).not.toEqual(tasks)
  expect(new Set(tasks.map((task) => task.id)).size).toBe(40)
  for (const kind of TASK_KINDS)
    expect(tasks.filter((task) => task.kind === kind)).toHaveLength(TASKS_PER_KIND)
})

it.each(tasks.map((task) => [task.id, task] as const))(
  "%s has a plan that can run, and keeps its answer out of the prompts",
  (_id, task) => {
    const seen = new Set<string>()
    for (const step of task.plan) {
      expect(step.dependsOn.every((id) => seen.has(id))).toBe(true)
      seen.add(step.id)
    }
    expect(task.plan.at(-1)!.id).toBe("answer")
    const prompts = [task.objective, ...task.plan.map((step) => step.description)].join("\n")
    expect(prompts).not.toContain(JSON.stringify(task.expected))
    expect(solves(task, `Here it is.\n${JSON.stringify(task.expected)}`)).toBe(true)
    expect(solves(task, "I could not tell.")).toBe(false)
  }
)

it("computes the answers from the files", () => {
  const [log] = tasks
  for (const [service, answer] of Object.entries(log.expected)) {
    const own = log.files["events.log"]
      .split("\n")
      .map((line) => line.split(" "))
      .filter((cells) => cells[1] === service)
    const slowest = own.reduce((a, b) => (parseInt(b[3]) > parseInt(a[3]) ? b : a))
    expect(answer).toEqual({
      errors: own.filter((cells) => cells[2] === "ERROR").length,
      slowest: slowest[4],
    })
  }

  const stock = tasks.find((task) => task.kind === "whole")!
  const rows = (name: string) =>
    new Map(
      stock.files[name]
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => [line.split(",")[0], line.split(",")] as const)
    )
  const [north, south] = [rows("north.csv"), rows("south.csv")]
  const where = (test: (sku: string) => boolean) => [...north.keys()].filter(test).sort()
  expect(stock.expected).toEqual({
    differ: where((sku) => south.has(sku) && south.get(sku)![1] !== north.get(sku)![1]),
    missing: where((sku) => !south.has(sku)),
    blocked: where((sku) => south.get(sku)?.[2] === "blocked"),
  })

  const rules = tasks.find((task) => task.kind === "ending")!
  const limits = new Map(
    [...rules.files["handbook.txt"].matchAll(/sets (\w+) to (\d+) at most/g)].map(
      ([, name, value]) => [name, Number(value)] as const
    )
  )
  for (const [service, over] of Object.entries(rules.expected))
    expect(over).toEqual(
      [...rules.files[`${service}.conf`].matchAll(/^(\w+) = (\d+)$/gm)]
        .filter(([, name, value]) => Number(value) > limits.get(name)!)
        .map(([, name]) => name)
        .sort()
    )

  const code = tasks.find((task) => task.kind === "chain")!
  const calls = new Map(
    [
      ...Object.values(code.files)
        .join("\n")
        .matchAll(/function (\w+)\(\) \{\n([^}]*)\}/g),
    ].map(
      ([, name, body]) => [name, [...body.matchAll(/(\w+)\(\)/g)].map(([, next]) => next)] as const
    )
  )
  const start = /Starting at (\w+)/.exec(code.objective)![1]
  const reached = new Set<string>()
  const walk = (name: string): number => {
    reached.add(name)
    return 1 + Math.max(0, ...calls.get(name)!.map(walk))
  }
  expect(code.expected.depth).toBe(walk(start))
  expect(code.expected.unused).toEqual(
    [...calls.keys()].filter((name) => !reached.has(name)).sort()
  )
})

it("reads the last object of an answer, and does not mind the order of a list", () => {
  expect(answerOf('first {"a":1} then {"b":{"c":[1]}} done')).toEqual({ b: { c: [1] } })
  expect(answerOf('```json\n{"a":["x"]}\n```')).toEqual({ a: ["x"] })
  expect(answerOf("no object {here")).toBeUndefined()
  const task = { ...tasks[0], expected: { a: ["x", "y"], n: 2 } }
  expect(solves(task, '{"n":2,"a":["y","x"]}')).toBe(true)
  expect(solves(task, '{"n":3,"a":["y","x"]}')).toBe(false)
  expect(solves(task, '{"n":2,"a":["y"]}')).toBe(false)
})
