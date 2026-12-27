/**
 * Forty synthetic tasks for comparing how many tokens a single agent and a
 * Squad need for the same work. Each has a plan, files to read and an answer a
 * program can check. The generator computes the answer; it never enters a
 * prompt.
 *
 * What a task needs from the long result it builds on decides whether giving
 * that result in brief can help, so the four kinds differ in exactly that:
 *
 * - `sections`: each reader needs its own section of it.
 * - `whole`: each reader needs all of it. A brief can only cost more here.
 * - `ending`: each reader needs what it concludes with.
 * - `chain`: it has one reader, who always gets it whole.
 */
export const TASK_KINDS = ["sections", "whole", "ending", "chain"] as const
export type TaskKind = (typeof TASK_KINDS)[number]
export const TASKS_PER_KIND = 10

export interface PlannedTask {
  id: string
  title: string
  description: string
  dependsOn: string[]
}

export interface TokenTask {
  id: string
  kind: TaskKind
  files: Record<string, string>
  /** The whole job in one prompt, for a single agent. */
  objective: string
  /** The same job as a plan. The last task gives the answer. */
  plan: PlannedTask[]
  expected: Record<string, unknown>
}

type Random = () => number
function randomOf(seed: number): Random {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}
const between = (random: Random, low: number, high: number) =>
  low + Math.floor(random() * (high - low + 1))
const pick = <T>(random: Random, items: readonly T[]): T =>
  items[Math.floor(random() * items.length)]
function shuffled<T>(random: Random, items: readonly T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

const answerShape = (shape: string) =>
  `End your answer with one JSON object on a line of its own and nothing after it: ${shape}`
const FINAL = "Put the answers together"

const SERVICES = ["billing", "catalog", "gateway", "mailer", "search"] as const

function sectionsTask(index: number, random: Random): TokenTask {
  const events = shuffled(
    random,
    SERVICES.flatMap((service) =>
      Array.from({ length: 36 }, () => ({
        service,
        level: pick(random, ["INFO", "INFO", "WARN", "ERROR"]),
        ms: 0,
      }))
    )
  )
  const times = shuffled(
    random,
    events.map((_, i) => 20 + i * 7)
  )
  events.forEach((event, i) => (event.ms = times[i]))
  const line = (event: (typeof events)[number], i: number) =>
    `${String(8 + Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")} ${event.service} ${event.level} ${event.ms}ms request-${1000 + i}`
  const asked = shuffled(random, SERVICES).slice(0, 3)
  const expected: Record<string, unknown> = {}
  for (const service of asked) {
    const own = events.map((event, i) => ({ ...event, i })).filter((e) => e.service === service)
    const slowest = own.reduce((a, b) => (b.ms > a.ms ? b : a))
    expected[service] = {
      errors: own.filter((event) => event.level === "ERROR").length,
      slowest: `request-${1000 + slowest.i}`,
    }
  }
  const shape = `{${asked.map((s) => `"${s}":{"errors":<number>,"slowest":"request-<n>"}`).join(",")}}`
  const report =
    "Read events.log and write it up by service: one heading `## <service>` for each service, and under it a table with every event of that service in the order of the log, one row each with time, level, milliseconds and request. Copy every event; the others work from your write-up."
  return {
    id: `sections-${index + 1}`,
    kind: "sections",
    files: { "events.log": events.map(line).join("\n") + "\n" },
    objective: `events.log holds one event per line: time, service, level, duration, request. For the services ${asked.join(", ")}: how many events have the level ERROR, and which request took longest? ${answerShape(shape)}`,
    plan: [
      { id: "write-up", title: "Write up the log", description: report, dependsOn: [] },
      ...asked.map((service) => ({
        id: `check-${service}`,
        title: `Check ${service}`,
        description: `From the write-up of the log: how many events of ${service} have the level ERROR, and which request of ${service} took longest? Answer in two short lines.`,
        dependsOn: ["write-up"],
      })),
      {
        id: "answer",
        title: FINAL,
        description: `Put the findings together. ${answerShape(shape)}`,
        dependsOn: asked.map((service) => `check-${service}`),
      },
    ],
    expected,
  }
}

const GOODS = ["bolt", "clamp", "gasket", "hinge", "lever", "nozzle", "panel", "rivet", "valve"]

function wholeTask(index: number, random: Random): TokenTask {
  const rows = Array.from({ length: 170 }, (_, i) => {
    const amount = between(random, 10, 400)
    return {
      sku: `${pick(random, GOODS)}-${100 + i}`,
      north: amount,
      south: amount,
      shelf: `${pick(random, ["A", "B", "C", "D"])}${between(random, 10, 39)}`,
      state: "ok",
    }
  })
  const [differ, missing, blocked] = [0, 1, 2].map((part) =>
    shuffled(random, rows)
      .filter((row) => row.state === "ok")
      .slice(0, 4 + ((index + part) % 3))
      .map((row) => {
        row.state = ["differ", "missing", "blocked"][part]
        return row
      })
  )
  for (const row of differ) row.south = row.north + pick(random, [-3, -2, 2, 3])
  const skus = (list: typeof rows) => list.map((row) => row.sku).sort()
  const north = shuffled(random, rows).map((row) => `${row.sku},${row.north},${row.shelf}`)
  const south = shuffled(random, rows)
    .filter((row) => row.state !== "missing")
    .map((row) => `${row.sku},${row.south},${row.state === "blocked" ? "blocked" : "free"}`)
  const shape = `{"differ":["<sku>"],"missing":["<sku>"],"blocked":["<sku>"]}`
  const table =
    "Read north.csv and south.csv and write one table with every article of north.csv, sorted by sku, one row each: sku, count in the north, shelf, count in the south (or `none`), and its state in the south. Copy every article; the others work from your table."
  const ask = (what: string) =>
    `From the table of both stocks, list the sku of every article ${what}. Give the list only.`
  return {
    id: `whole-${index + 1}`,
    kind: "whole",
    files: {
      "north.csv": `sku,count,shelf\n${north.join("\n")}\n`,
      "south.csv": `sku,count,state\n${south.join("\n")}\n`,
    },
    objective: `north.csv and south.csv list the stock of the same articles in two warehouses. Which articles have a different count in the two files, which are missing from south.csv, and which are blocked in the south? ${answerShape(shape)}`,
    plan: [
      { id: "table", title: "Bring both stocks together", description: table, dependsOn: [] },
      {
        id: "differ",
        title: "Find different counts",
        description: ask("that both have, with a different count"),
        dependsOn: ["table"],
      },
      {
        id: "missing",
        title: "Find missing articles",
        description: ask("the south does not have"),
        dependsOn: ["table"],
      },
      {
        id: "blocked",
        title: "Find blocked articles",
        description: ask("blocked in the south"),
        dependsOn: ["table"],
      },
      {
        id: "answer",
        title: FINAL,
        description: `Put the three lists together. ${answerShape(shape)}`,
        dependsOn: ["differ", "missing", "blocked"],
      },
    ],
    expected: { differ: skus(differ), missing: skus(missing), blocked: skus(blocked) },
  }
}

const SETTINGS = ["timeout", "retries", "pool", "backlog", "cache", "workers", "burst", "linger"]
const RULE_SUBJECTS = ["The owner", "Each team", "The operator", "A reviewer", "The release lead"]
const RULE_ACTS = [
  "records every change of this kind in the journal before it is made",
  "checks the result on a second machine and keeps the output for a month",
  "announces the work one day ahead and names a person who can stop it",
  "keeps a copy of the previous state until the next release is out",
  "asks for a second opinion whenever the change touches stored data",
]

function endingTask(index: number, random: Random): TokenTask {
  const limits = Object.fromEntries(SETTINGS.map((name) => [name, between(random, 20, 90)]))
  const rules = Array.from(
    { length: 70 },
    (_, i) =>
      `${i + 1}. ${pick(random, RULE_SUBJECTS)} ${pick(random, RULE_ACTS)} (case ${between(random, 100, 999)}).`
  )
  // Every limit is stated once, inside a rule, in no order.
  shuffled(random, SETTINGS).forEach((name, i) => {
    const at = 4 + i * 8
    rules[at] = `${at + 1}. A service sets ${name} to ${limits[name]} at most.`
  })
  const services = shuffled(random, SERVICES).slice(0, 3)
  const expected: Record<string, unknown> = {}
  const files: Record<string, string> = { "handbook.txt": rules.join("\n") + "\n" }
  services.forEach((service, part) => {
    const over = shuffled(random, SETTINGS).slice(0, 2 + ((index + part) % 2))
    files[`${service}.conf`] =
      shuffled(random, SETTINGS)
        .map((name) => {
          const value = limits[name] + (over.includes(name) ? 1 : -1) * between(random, 1, 9)
          return `${name} = ${value}`
        })
        .join("\n") + "\n"
    expected[service] = [...over].sort()
  })
  const shape = `{${services.map((s) => `"${s}":["<setting>"]`).join(",")}}`
  return {
    id: `ending-${index + 1}`,
    kind: "ending",
    files,
    objective: `handbook.txt states a highest value for several settings, among many other rules. Which settings in ${services.map((s) => `${s}.conf`).join(", ")} are above that value? ${answerShape(shape)}`,
    plan: [
      {
        id: "handbook",
        title: "Go through the handbook",
        description:
          "Read handbook.txt and write it up for the others: every rule with its number and its full wording, one per line, and then, as the last part, a heading `## Limits` with one line `<setting> <highest value>` for every setting the rules limit.",
        dependsOn: [],
      },
      ...services.map((service) => ({
        id: `check-${service}`,
        title: `Check ${service}.conf`,
        description: `Read ${service}.conf and compare it with the limits from the handbook. Name every setting that is above its limit. Give the names only.`,
        dependsOn: ["handbook"],
      })),
      {
        id: "answer",
        title: FINAL,
        description: `Put the findings together. ${answerShape(shape)}`,
        dependsOn: services.map((service) => `check-${service}`),
      },
    ],
    expected,
  }
}

const VERBS = ["load", "merge", "parse", "render", "score", "store", "trim", "verify"]

function chainTask(index: number, random: Random): TokenTask {
  const names = VERBS.flatMap((verb) => ["Page", "Table", "User"].map((noun) => verb + noun))
  const order = shuffled(random, names)
  const unused = order.slice(-(3 + (index % 3)))
  const used = order.slice(0, -unused.length)
  const calls = new Map(order.map((name) => [name, new Set<string>()]))
  // `used[0]` starts everything; each later one is called by an earlier one.
  used.forEach((name, i) => {
    if (i > 0) calls.get(used[between(random, Math.max(0, i - 4), i - 1)])!.add(name)
  })
  // An unused function may call used ones, never the other way round.
  for (const name of unused) calls.get(name)!.add(pick(random, used.slice(1)))
  let depth = 0
  const deepest = (name: string, level: number): void => {
    depth = Math.max(depth, level)
    for (const next of calls.get(name)!) deepest(next, level + 1)
  }
  deepest(used[0], 1)
  const source = (list: string[]) =>
    list
      .map((name) => {
        const body = [...calls.get(name)!].map((next) => `  ${next}()`)
        return `function ${name}() {\n${(body.length ? body : ["  return"]).join("\n")}\n}\n`
      })
      .join("\n")
  const placed = shuffled(random, names)
  const shape = `{"unused":["<name>"],"depth":<number>}`
  const question = `Starting at ${used[0]}: which functions are never reached, and how many functions are on the longest chain of calls, ${used[0]} included?`
  return {
    id: `chain-${index + 1}`,
    kind: "chain",
    files: Object.fromEntries(
      [0, 1, 2].map((part) => [`part${part + 1}.js`, source(placed.slice(part * 8, part * 8 + 8))])
    ),
    objective: `part1.js, part2.js and part3.js hold functions that call each other. ${question} ${answerShape(shape)}`,
    plan: [
      {
        id: "calls",
        title: "List the calls",
        description:
          "Read part1.js, part2.js and part3.js and list every function with the file it is in and the functions it calls, one per line.",
        dependsOn: [],
      },
      {
        id: "reach",
        title: "Follow the calls",
        description: `From the list of calls: ${question} Show how you got there.`,
        dependsOn: ["calls"],
      },
      {
        id: "answer",
        title: FINAL,
        description: `${question} Check the finding against the files and give the answer. ${answerShape(shape)}`,
        dependsOn: ["reach"],
      },
    ],
    expected: { unused: [...unused].sort(), depth },
  }
}

const MAKERS: Record<TaskKind, (index: number, random: Random) => TokenTask> = {
  sections: sectionsTask,
  whole: wholeTask,
  ending: endingTask,
  chain: chainTask,
}

export function tokenTasks(seed = 20261224): TokenTask[] {
  return TASK_KINDS.flatMap((kind, k) =>
    Array.from({ length: TASKS_PER_KIND }, (_, i) =>
      MAKERS[kind](i, randomOf(seed + k * 1_000 + i))
    )
  )
}

/** The last JSON object of an answer, whatever stands around it. */
export function answerOf(output: string): Record<string, unknown> | undefined {
  for (let end = output.lastIndexOf("}"); end >= 0; end = output.lastIndexOf("}", end - 1)) {
    for (let start = output.lastIndexOf("{", end); start >= 0;) {
      try {
        const value: unknown = JSON.parse(output.slice(start, end + 1))
        // An inner object parses first; the answer is the widest one.
        let widest = value as Record<string, unknown>
        for (let at = output.lastIndexOf("{", start - 1); start > 0 && at >= 0;) {
          try {
            widest = JSON.parse(output.slice(at, end + 1)) as Record<string, unknown>
          } catch {
            /* not a start of this object */
          }
          if (at === 0) break
          at = output.lastIndexOf("{", at - 1)
        }
        return widest
      } catch {
        if (start === 0) break
        start = output.lastIndexOf("{", start - 1)
      }
    }
    if (end === 0) break
  }
  return undefined
}

/** Names in any order count as the same list. */
const settled = (value: unknown): unknown =>
  Array.isArray(value)
    ? [...value].map(String).sort()
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([key, item]) => [key, settled(item)])
        )
      : value

export function solves(task: TokenTask, output: string): boolean {
  const answer = answerOf(output)
  return (
    answer !== undefined &&
    JSON.stringify(settled(answer)) === JSON.stringify(settled(task.expected))
  )
}
