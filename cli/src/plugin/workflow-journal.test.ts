import { mkdtempSync, rmSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { openWorkspaceJournal } from "./workflow-journal"

const hash = (text: string) => createHash("sha256").update(text).digest("hex")
const scope = {
  root: "/p",
  headOid: "a".repeat(40),
  spaceId: "2113",
  runId: "56",
  path: "flow.json",
  workflowId: "f",
  sessionId: "s",
  sha256: hash("before"),
  propose: true,
  expiresAt: Date.now() + 60000,
}
const request = {
  ...scope,
  before: "before",
  after: "after",
  beforeSha256: hash("before"),
  afterSha256: hash("after"),
  proposalId: "p",
  reviewId: "r",
  action: "apply" as const,
}
let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kit-resume-"))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))
function open(mode: "new" | "resume" | "reauthorize", identity = "owner", override = {}) {
  return openWorkspaceJournal({ ...scope, ...override }, identity, {
    home,
    mode,
    directory: ".private",
    readerBinding: true,
  })
}
it("binds a restart to the original lease, principal, deadline and approval", () => {
  const first = open("new")
  expect(() => open("resume")).toThrow()
  first.save({ slot: 1, phase: "apply", apply: request })
  first.close()
  expect(() => open("resume", "changed")).toThrow()
  for (const change of [
    { headOid: "c".repeat(40) },
    { sessionId: "other" },
    { expiresAt: scope.expiresAt + 1 },
    { propose: false },
  ])
    expect(() => open("resume", "owner", change)).toThrow()
  const resumed = open("resume")
  expect(resumed.entry?.apply.after).toBe("after")
  expect(() => first.save(null)).toThrow()
  resumed.close()
  const dir = join(home, "kit-recovery")
  const file = join(
    dir,
    readdirSync(dir).find((x) => x.endsWith(".json"))!
  )
  const raw = readFileSync(file, "utf8")
  expect(raw).not.toContain("owner")
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600)
  writeFileSync(file, raw.replace('"after":"after"', '"after":"changed"'))
  expect(() => open("resume")).toThrow()
})
it("never silently creates a missing, expired or explicitly retired lease", () => {
  expect(() => open("resume")).toThrow()
  const journal = open("new")
  journal.close()
  expect(() => open("resume")).toThrow()
  expect(() => open("new", "owner", { expiresAt: Date.now() - 1 })).toThrow()
})

it("retains failed resumptions and requires fresh authority to reopen an expired pending write", () => {
  const j = open("new")
  j.close(true)
  const restored = open("resume")
  restored.save({ slot: 1, phase: "apply", apply: request })
  restored.close()
  const now = jest.spyOn(Date, "now").mockReturnValue(scope.expiresAt + 1)
  const fresh = { expiresAt: scope.expiresAt + 10000 }
  try {
    expect(() => open("new", "owner", fresh)).toThrow()
    expect(() => open("resume", "owner", fresh)).toThrow()
    expect(() => open("reauthorize", "different", fresh)).toThrow()
    const renewed = open("reauthorize", "owner", fresh)
    expect(renewed.entry?.apply.reviewId).toBe("r")
    renewed.save(null)
    renewed.close()
  } finally {
    now.mockRestore()
  }
})
it("does not block a new lease on a retired clean record after expiry", () => {
  const j = open("new")
  j.close(true)
  const now = jest.spyOn(Date, "now").mockReturnValue(scope.expiresAt + 1)
  try {
    const renewed = open("new", "owner", { expiresAt: scope.expiresAt + 50000, sessionId: "fresh" })
    renewed.close()
  } finally {
    now.mockRestore()
  }
})

it("preserves independent read-only Squad bindings while another session owns the writer", () => {
  const writer = open("new")
  const reader = { sessionId: "read", squadId: "squad", propose: false }
  const first = open("new", "owner", reader)
  first.close(true)
  expect(() => open("resume", "owner", { ...reader, squadId: "wrong" })).toThrow()
  expect(() => open("resume", "owner", { ...reader, squadId: undefined })).toThrow()
  open("resume", "owner", reader).close()
  expect(() => open("new", "owner", { sessionId: "other" })).toThrow()
  writer.close()
})
it("does not reinterpret a guarded intent as legacy or bind it to a different session", () => {
  const guarded = { guardedWrites: true }
  const j = open("new", "owner", guarded)
  j.save({ slot: 1, phase: "apply", apply: { ...request, reviewId: crypto.randomUUID() } })
  j.close()
  expect(() => open("resume")).toThrow("invalid")
  expect(() => open("resume", "owner", { ...guarded, sessionId: "another" })).toThrow("invalid")
  const resumed = open("resume", "owner", guarded)
  expect(resumed.entry?.phase).toBe("apply")
  resumed.close()
})
