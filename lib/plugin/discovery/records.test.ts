import { checkReadResult, failureCode, plainLine } from "./records"
import { MAX_DISCOVERY_RECORDS } from "./protocol"

const ALL = ["service", "worktree", "project", "host", "environment"] as const
const check = (records: unknown[], isThisHost = true) =>
  checkReadResult({ records, complete: true }, ALL, isThisHost)

describe("what an adapter returned", () => {
  it("keeps what each kind of record shows", () => {
    const records = [
      { kind: "service", id: "a", name: "Ollama", engine: "ollama", models: ["x"] },
      { kind: "worktree", id: "b", name: "w", path: "/repo/w", place: "this-host", branch: "main" },
      { kind: "project", id: "c", name: "p", path: "C:\\repo", place: "another-host" },
      { kind: "host", id: "d", name: "h", sshAlias: "box", platform: "linux", detail: "saved" },
      { kind: "environment", id: "e", name: "e", toolVersion: "1.2.3" },
      { kind: "host", id: "f", name: "o", nameKey: "other", detail: "saved", detailKey: "saved" },
    ]
    expect(check(records)).toEqual({ records, complete: true })
  })

  it("removes control characters and marks that reverse the text", () => {
    const [record] = check([
      {
        kind: "host",
        id: "a",
        name: "\u001b[31mred\u202egnp.exe\n",
        detail: "x".repeat(500),
        extra: "<script>",
      },
    ]).records
    expect(record.name).toBe("[31mred gnp.exe")
    expect(record.detail).toHaveLength(200)
    expect(record).not.toHaveProperty("extra")
    expect(plainLine("\u0000\n ")).toBeUndefined()
  })

  it("says that it is incomplete when a row had to go", () => {
    const good = { kind: "worktree", id: "ok", name: "ok", path: "/ok", place: "this-host" }
    for (const row of [
      null,
      "text",
      {},
      { ...good, id: "" },
      { ...good, id: "x".repeat(600) },
      { ...good, name: " " },
      { ...good, path: "relative/path" },
      { ...good, path: "/a\nb" },
      { ...good, path: `/${"x".repeat(5000)}` },
    ]) {
      expect(check([row, good])).toEqual({ records: [good], complete: false })
    }
    const many = Array.from({ length: MAX_DISCOVERY_RECORDS + 1 }, (_, id) => ({
      ...good,
      id: String(id),
    }))
    const cut = check(many)
    expect(cut.records).toHaveLength(MAX_DISCOVERY_RECORDS)
    expect(cut.complete).toBe(false)
  })

  it("leaves out what the read did not declare, and a second row with the same id", () => {
    const host = { kind: "host", id: "a", name: "h" }
    expect(
      checkReadResult(
        {
          records: [host, { ...host, name: "again" }, { kind: "environment", id: "e", name: "e" }],
          complete: true,
        },
        ["host"],
        true
      )
    ).toEqual({ records: [host], complete: true })
  })

  it("believes `this-host` only from an endpoint of this Host", () => {
    const row = { kind: "project", id: "a", name: "p", path: "/p", place: "this-host" }
    expect(check([row], false).records).toEqual([{ ...row, place: "unknown" }])
    expect(check([{ ...row, place: "elsewhere" }]).records).toEqual([{ ...row, place: "unknown" }])
  })

  it("is not a result without records", () => {
    for (const answer of [undefined, null, [], {}, { records: "none" }]) {
      expect(() => checkReadResult(answer, ALL, true)).toThrow(
        expect.objectContaining({ reason: "unexpected-output" })
      )
    }
  })
})

it("names the cause of a failure from a closed list", () => {
  expect(failureCode(Object.assign(new Error(), { reason: "not-running" }))).toBe("not-running")
  expect(failureCode(Object.assign(new Error(), { reason: "my own words" }))).toBe("plugin-error")
  for (const [code, shown] of [
    ["SIGN_IN_REQUIRED", "sign-in-required"],
    ["DEPENDENCY_MISSING", "program-missing"],
    ["CONFIRMATION_REQUIRED", "confirmation-required"],
    ["UNAVAILABLE", "unreachable"],
    ["TIMEOUT", "timeout"],
    ["OUTPUT_TRUNCATED", "unexpected-output"],
    ["CANCELLED", "cancelled"],
    ["TOOL_FAILED", "plugin-error"],
  ]) {
    expect(failureCode(Object.assign(new Error(), { code }))).toBe(shown)
  }
  expect(failureCode(undefined)).toBe("plugin-error")
})
