import {
  agentProcessMark,
  carriesMark,
  isAgentProcessId,
  parseLsofCwds,
  parseMacProcesses,
  selectAgentProcesses,
  type ProcessRow,
} from "./agent-processes"

const HOST = 500
const row = (pid: number, parent: number, extra: Partial<ProcessRow> = {}): ProcessRow => ({
  pid,
  parent,
  started: "t",
  marked: false,
  ...extra,
})
const pids = (ids: string[]) => ids.map((id) => Number(id.split("@")[0]))

describe("selectAgentProcesses", () => {
  const select = (
    rows: ProcessRow[],
    query: Partial<Parameters<typeof selectAgentProcesses>[1]> = {},
    host = HOST
  ) => pids(selectAgentProcesses(rows, { leaders: [10], workspace: "/repo", ...query }, host))

  it("lists what the agent started, at any depth, and not the agent", () => {
    const rows = [
      row(10, HOST, { marked: true }),
      row(13, 12),
      row(12, 11),
      row(11, 10),
      row(20, 1),
    ]
    expect(select(rows)).toEqual([11, 12, 13])
  })

  it("finds a detached process by its mark, with what it started", () => {
    expect(select([row(10, HOST), row(30, 1, { marked: true }), row(31, 30)])).toEqual([30, 31])
  })

  it.each([
    ["in the workspace", "/repo", true],
    ["below it", "/repo/web", true],
    ["beside it", "/repo-other", false],
    ["above it", "/", false],
    ["nowhere known", undefined, false],
  ])("takes an orphan that works %s: %s", (_name, cwd, found) => {
    expect(select([row(30, 1, { cwd })])).toEqual(found ? [30] : [])
    // The person's own shell, started from a terminal.
    expect(select([row(29, 1), row(30, 29, { cwd })])).toEqual([])
  })

  it("does not take the host's own children for orphans when the host is pid 1", () => {
    expect(select([row(30, 1, { cwd: "/repo" })], {}, 1)).toEqual([])
  })

  it("keeps listing a known process that nothing links to the agent any more", () => {
    const rows = [row(30, 1), row(31, 1, { started: "later" })]
    expect(select(rows, { known: ["30@t", "31@t"], leaders: [] })).toEqual([30])
  })

  it("tells two processes with one pid apart by their start", () => {
    const ids = (started: string) =>
      selectAgentProcesses([row(11, 10, { started })], { leaders: [10] })
    expect(ids("a")).not.toEqual(ids("b"))
  })
})

it("matches an agent's processes and no other agent's", () => {
  const mark = `COGNIA_AGENT_PROCESS=${agentProcessMark("codex", HOST)}`
  expect(mark).toBe("COGNIA_AGENT_PROCESS=500/codex")
  for (const tail of ["", ":session-1", " HOME=/me", "\0HOME=/me"]) {
    expect(carriesMark(`node server.js A=1 ${mark}${tail}`, mark)).toBe(true)
  }
  expect(carriesMark(`${mark}-2`, mark)).toBe(false)
  expect(carriesMark(`${mark}-2 ${mark}`, mark)).toBe(true)
  expect(carriesMark("COGNIA_AGENT_PROCESS=501/codex", mark)).toBe(false)

  expect(isAgentProcessId("codex", "codex")).toBe(true)
  expect(isAgentProcessId("codex:iso:k", "codex")).toBe(true)
  expect(isAgentProcessId("codex-2", "codex")).toBe(false)
})

it("reads macOS's process list with its environments", () => {
  const listing = [
    " 7002  7001 S    Wed Dec 30 20:34:19 2026     node -e x COGNIA_AGENT_PROCESS=500/a:1 HOME=/me",
    "  704     1 Ss   Fri Dec  4 08:01:02 2026     sleep 25",
    " 7009  7001 Z    Wed Dec 30 20:34:20 2026     (node)",
    "garbage",
  ].join("\n")
  expect(parseMacProcesses(listing, "COGNIA_AGENT_PROCESS=500/a")).toEqual([
    { pid: 7002, parent: 7001, started: "Wed Dec 30 20:34:19 2026", marked: true },
    { pid: 704, parent: 1, started: "Fri Dec 4 08:01:02 2026", marked: false },
  ])
})

it("reads the working directories lsof reports", () => {
  expect([...parseLsofCwds("p7\nfcwd\nn/repo\np8\nfcwd\nn/a b\n")]).toEqual([
    [7, "/repo"],
    [8, "/a b"],
  ])
})
