import fs from "node:fs"
import path from "node:path"

export const GROUPS = ["single", "squad", "autonomous", "brief"]
const PAIRS = [
  ["brief", "squad"],
  ["autonomous", "squad"],
  ["brief", "autonomous"],
  ["squad", "single"],
]
const DRAWS = 4_000

/** Every token of the calls, cached or not. */
export const totalOf = (row) => row.input + row.cacheRead + row.cacheWritten + row.output
/** Without what the provider read from its cache, which it bills at a fraction. */
const freshOf = (row) => row.input + row.cacheWritten + row.output
const sum = (rows, of) => rows.reduce((total, row) => total + of(row), 0)

/** Tokens of all runs, failed ones too, for each task solved. `null`: none was. */
export function perSolved(rows, of = totalOf) {
  const solved = rows.filter((row) => row.solved).length
  return solved === 0 ? null : sum(rows, of) / solved
}

export function percentile(values, share) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)]
}

function randomOf(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * `left` against `right` on the tasks both did. The interval comes from
 * drawing whole tasks again, so the runs of one task stay together.
 */
export function compare(records, left, right, seed = 20261224) {
  const byTask = new Map()
  for (const row of records) {
    if (row.group !== left && row.group !== right) continue
    byTask.set(row.task, { ...byTask.get(row.task), [row.group]: row })
  }
  const pairs = [...byTask.values()].filter((pair) => pair[left] && pair[right])
  if (pairs.length === 0) return null
  const measure = (drawn) => {
    const a = drawn.map((pair) => pair[left])
    const b = drawn.map((pair) => pair[right])
    const [of, against] = [perSolved(a), perSolved(b)]
    const share = (rows) => rows.filter((row) => row.solved).length / rows.length
    return {
      tokens: of === null || against === null ? null : of / against - 1,
      solved: share(a) - share(b),
      p95: percentile(a.map(timeOf), 0.95) / percentile(b.map(timeOf), 0.95) - 1,
    }
  }
  const random = randomOf(seed)
  const draws = Array.from({ length: DRAWS }, () =>
    measure(pairs.map(() => pairs[Math.floor(random() * pairs.length)]))
  )
  const interval = (field) => {
    const values = draws.map((draw) => draw[field]).filter((value) => value !== null)
    return [percentile(values, 0.025), percentile(values, 0.975)]
  }
  return {
    tasks: pairs.length,
    ...measure(pairs),
    tokensInterval: interval("tokens"),
    solvedInterval: interval("solved"),
  }
}
const timeOf = (row) => row.elapsedMs

/** `records` count; `unserved` are the runs set aside because the provider failed them. */
export function readRecords(runDir, kind = "records") {
  return fs
    .readdirSync(runDir)
    .filter((name) => new RegExp(`^${kind}-\\d+\\.jsonl$`).test(name))
    .sort()
    .flatMap((name) => fs.readFileSync(path.join(runDir, name), "utf8").split("\n"))
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

const thousand = (value) => (value === null ? "none solved" : `${(value / 1000).toFixed(1)}k`)
const percent = (value) =>
  value === null ? "n/a" : `${value > 0 ? "+" : ""}${(value * 100).toFixed(1)}%`
const points = (value) => `${value > 0 ? "+" : ""}${(value * 100).toFixed(1)} pp`
const seconds = (value) => (value === null ? "n/a" : `${Math.round(value / 1000)} s`)
const table = (head, rows) =>
  [head, head.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n")

export function summary(records) {
  const groups = GROUPS.filter((group) => records.some((row) => row.group === group))
  const kinds = [...new Set(records.map((row) => row.kind))]
  const of = (group, kind) =>
    records.filter((row) => row.group === group && (!kind || row.kind === kind))
  const tool = (rows, name) => sum(rows, (row) => row.tools?.[name] ?? 0)
  const sections = [
    "## Groups",
    table(
      [
        "Group",
        "Solved",
        "Tokens per solved task",
        "Without cache reads",
        "Output per solved task",
        "Calls per run",
        "p50",
        "p95",
        "Results read again",
        "Calls not measured",
      ],
      groups.map((group) => {
        const rows = of(group)
        return [
          group,
          `${rows.filter((row) => row.solved).length}/${rows.length}`,
          thousand(perSolved(rows)),
          thousand(perSolved(rows, freshOf)),
          thousand(perSolved(rows, (row) => row.output)),
          (sum(rows, (row) => row.calls) / rows.length).toFixed(1),
          seconds(percentile(rows.map(timeOf), 0.5)),
          seconds(percentile(rows.map(timeOf), 0.95)),
          tool(rows, "team_read_memory"),
          sum(rows, (row) => row.unmeasured),
        ]
      })
    ),
    "## Tokens per solved task, by kind of task",
    table(
      ["Kind", ...groups],
      kinds.map((kind) => [
        kind,
        ...groups.map((group) => {
          const rows = of(group, kind)
          return `${thousand(perSolved(rows))} (${rows.filter((row) => row.solved).length}/${rows.length})`
        }),
      ])
    ),
    "## Comparisons, task by task",
    table(
      ["Pair", "Tasks", "Tokens per solved task", "95% interval", "Solved", "95% interval", "p95"],
      PAIRS.filter(([a, b]) => groups.includes(a) && groups.includes(b)).flatMap(([a, b]) => {
        const result = compare(records, a, b)
        if (!result) return []
        return [
          [
            `${a} against ${b}`,
            result.tasks,
            percent(result.tokens),
            result.tokensInterval.map(percent).join(" to "),
            points(result.solved),
            result.solvedInterval.map(points).join(" to "),
            percent(result.p95),
          ],
        ]
      })
    ),
  ]
  const asked = records.filter((row) => Object.keys(row.asked ?? {}).length > 0)
  if (asked.length > 0)
    sections.push(
      "## Waited for a person",
      asked
        .map((row) => `- ${row.task} ${row.group}: ${Object.keys(row.asked).join(", ")}`)
        .join("\n")
    )
  const unsolved = records.filter((row) => !row.solved)
  if (unsolved.length > 0)
    sections.push(
      "## Not solved",
      unsolved
        .map(
          (row) =>
            `- ${row.task} ${row.group}: ${row.status}${row.reason ? `, ${row.reason.slice(0, 160)}` : ", wrong answer"}`
        )
        .join("\n")
    )
  return `${sections.join("\n\n")}\n`
}

export function summarise(runDir) {
  const unserved = readRecords(runDir, "unserved")
  const text = summary(readRecords(runDir))
  if (unserved.length === 0) return text
  const counts = GROUPS.map((group) => unserved.filter((row) => row.group === group).length)
  return `${text}\n## Set aside\n\nThe provider did not serve a call, so the run was made again: ${GROUPS.map((group, i) => `${group} ${counts[i]}`).join(", ")}\n`
}
