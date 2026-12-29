import { readToolOutcomes, readWorkRecord, renderWorkRecord, type WorkMessage } from "./work-record"

let seq = 0
const call = (toolName: string, input: unknown, result: Record<string, unknown> = {}) => ({
  type: "dynamic-tool",
  toolName,
  toolCallId: `c${(seq += 1)}`,
  state: "output-available",
  output: "",
  input,
  ...result,
})
const failed = (toolName: string, input: unknown, errorText: string) =>
  call(toolName, input, { state: "output-error", errorText, output: undefined })
const turn = (id: string, parts: unknown[], createdAt = 0): WorkMessage =>
  ({ id, role: "assistant", parts, metadata: { createdAt } }) as WorkMessage
const read = (...parts: unknown[]) => readWorkRecord([turn("m", parts)])

describe("what failed", () => {
  it("reports the last failure with its command and the lines that say why", () => {
    const work = read(
      failed("Bash", { command: "docker compose up" }, "Starting\nError: port 5432 is in use\nbye")
    )
    expect(work.failures).toEqual([
      {
        messageId: "m",
        tool: "Bash",
        target: "docker compose up",
        error: "Error: port 5432 is in use",
        denied: false,
      },
    ])
  })

  it("drops a failure the same call later got past, and keeps one tried another way", () => {
    const work = read(
      failed("Bash", { command: "docker compose up" }, "daemon not running"),
      failed("Bash", { command: "docker ps" }, "daemon not running"),
      call("Bash", { command: "docker compose up" })
    )
    expect(work.failures.map((failure) => failure.target)).toEqual(["docker ps"])
  })

  it("tells a refusal by the person from a refusal by the system", () => {
    const work = read(
      failed("Bash", { command: "rm -rf build" }, "The user denied this tool call."),
      failed("Bash", { command: "cat /etc/shadow" }, "cat: /etc/shadow: Permission denied")
    )
    expect(work.failures.map(({ target, denied }) => [target, denied])).toEqual([
      ["cat /etc/shadow", false],
      ["rm -rf build", true],
    ])
  })

  it("reads an exit status as well as an error state", () => {
    const work = read(
      call("shell", { command: ["bash", "-lc", "false"] }, { output: { exitCode: 1 } })
    )
    expect(work.failures[0]).toMatchObject({ target: "false" })
  })
})

describe("what was checked", () => {
  it("keeps the last run of each check and what changed after it", () => {
    const work = readWorkRecord([
      turn(
        "one",
        [failed("Bash", { command: "pnpm test -- a" }, "Tests: 1 failed, 2 passed")],
        1_000
      ),
      turn(
        "two",
        [
          call("Edit", { file_path: "src/a.ts" }),
          call("Bash", { command: "pnpm test -- a" }, { output: "Tests: 3 passed, 3 total" }),
          call("Bash", { command: "pnpm lint" }),
          call("Write", { file_path: "src/b.ts" }),
        ],
        2_000
      ),
    ])
    expect(work.checks).toEqual([
      {
        messageId: "two",
        at: 2_000,
        command: "pnpm lint",
        result: "passed",
        changedSince: ["src/b.ts"],
      },
      {
        messageId: "two",
        at: 2_000,
        command: "pnpm test -- a",
        result: "passed",
        summary: { passed: 3, failed: 0 },
        changedSince: ["src/b.ts"],
      },
    ])
    expect(work.uncheckedFiles).toEqual(["src/b.ts"])
    // The earlier failing run is history, and a check is not also a failed attempt.
    expect(work.failures).toEqual([])
  })

  it("reads every file of a Codex change", () => {
    const change = call("Edit", { changes: [{ path: "a.ts" }, { path: "b.ts" }] })
    expect(read(change).uncheckedFiles).toEqual(["a.ts", "b.ts"])
  })

  it("does not call a check passed when a pipe hid its exit status", () => {
    const piped = { command: "pnpm test | tail -5" }
    expect(read(call("Bash", piped, { output: "Done" })).checks[0]?.result).toBe("unclear")
    expect(
      read(call("Bash", piped, { output: "Tests: 2 failed, 1 passed" })).checks[0]?.result
    ).toBe("failed")
    expect(read(call("Bash", piped, { output: "Tests: 1 passed" })).checks[0]?.result).toBe(
      "passed"
    )
    const chained = failed("Bash", { command: "pnpm lint && git push" }, "rejected")
    expect(read(chained).checks[0]?.result).toBe("unclear")
  })

  it("lists every changed file when no check passed, and none written by a failed edit", () => {
    const work = read(
      call("Edit", { file_path: "a.ts" }),
      failed("Bash", { command: "pnpm typecheck" }, "a.ts(1,1): error TS1005"),
      call("Edit", { file_path: "b.ts" }),
      failed("Edit", { file_path: "c.ts" }, "String to replace not found")
    )
    expect(work.uncheckedFiles).toEqual(["a.ts", "b.ts"])
  })
})

it("lists the open steps of the plan and of the agent's own list", () => {
  const work = readWorkRecord(
    [
      turn("m", [
        call("TodoWrite", {
          todos: [
            { content: "write code", status: "completed" },
            { content: "write tests", status: "in_progress" },
          ],
        }),
      ]),
    ],
    { plan: { steps: [{ id: "s", title: "ship it", status: "pending", order: 0 }] as never } }
  )
  expect(work.openSteps.map((step) => step.title)).toEqual(["ship it", "write tests"])
  expect(renderWorkRecord(work, 1_000)).toContain("- next: [in_progress] write tests")
})

it("ignores calls that have not settled and messages by anyone else", () => {
  const running = call("Bash", { command: "pnpm test" }, { state: "input-available" })
  const user = { ...turn("u", [call("Bash", { command: "ls" })]), role: "user" } as WorkMessage
  expect(readToolOutcomes([turn("m", [running]), user])).toEqual([])
})

describe("renderWorkRecord", () => {
  const many = readWorkRecord([
    turn("m", [
      ...Array.from({ length: 30 }, (_, i) => failed("Bash", { command: `try-${i}` }, "error: no")),
      ...Array.from({ length: 30 }, (_, i) => call("Edit", { file_path: `file-${i}.ts` })),
      failed("Bash", { command: "pnpm test" }, "Tests: 1 failed"),
    ]),
  ])

  it("says nothing when there is nothing to say or no room", () => {
    expect(renderWorkRecord(readWorkRecord([]), 5_000)).toBe("")
    expect(renderWorkRecord(many, 100)).toBe("")
  })

  it("trims entry by entry, keeps every section, and says how much it left out", () => {
    const text = renderWorkRecord(many, 1_200)
    expect(text.length).toBeLessThanOrEqual(1_200)
    expect(text).toContain("`try-29`")
    expect(text).toContain("failed: `pnpm test` (0 passed, 1 failed)")
    expect(text).toContain("- file-0.ts")
    expect(text.match(/\(\d+ more not listed\)/g)).toHaveLength(2)
    expect(renderWorkRecord(many, 100_000)).not.toContain("more not listed")
  })
})
