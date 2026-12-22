/**
 * `workspaceMemberships` has exactly one production writer — ADR-0149 §4.
 *
 * # Why this test exists at all
 *
 * It was written in Batch 5 to pin the OPPOSITE: at that point nothing wrote
 * these rows, so "guest" was a shape the code could describe and nothing could
 * ever be in. The test walked the tree for a writer and asserted there was
 * none, so the claim in the ADR could not rot into a stale comment.
 *
 * Batch 7 gave it one. `lib/collab/sync.ts` writes what the collaboration
 * server says, `pullCollabMemberships` for the caller's own seats and
 * `pullCollabWorkspaces` for everybody else's, through the writers
 * `lib/db/identity.ts` exports. That is what makes a guest reachable, and
 * visible to somebody other than themselves. The test survives, inverted:
 * there must be exactly one writer, and it must be that module.
 *
 * # What counts as writing
 *
 * Calling any function `lib/db/identity.ts` exports that changes the table, or
 * opening the table directly. The functions are read off that file rather than
 * named here: this test once looked for a single name, the sync moved to
 * others, and it went on checking a function nobody called.
 *
 * # Why one, and not "at least one"
 *
 * ADR-0149 §6 makes the server authoritative for membership. A second writer
 * would be a second opinion about who belongs where, and the local one would
 * win whenever it ran last — which is how a revoked person keeps their access
 * on one machine. If a second writer is ever right, it should be hard enough
 * to add that somebody has to come here and say why.
 */

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"

/** The one module allowed to write a workspace membership. */
const AUTHORIZED_WRITER = "lib/collab/sync.ts"

const ACCESSOR = "lib/db/identity.ts"

/** Source files that may hold the table without being a second opinion about it. */
const EXEMPT = [
  // The accessor itself, and the schema that declares the table.
  /^lib\/db\/(identity|schema)\.ts$/,
  // Re-keys rows the sync wrote when a person's id becomes canonical. It
  // changes whose id a seat is under, never who has one.
  /^lib\/identity\/reconcile-user-id\.ts$/,
  // Any test may seed one: the point is production callers.
  /\.test\.tsx?$/,
]

/** The exported functions of `source` that change the table, themselves or through another. */
function membershipWriters(source: string): string[] {
  const bodies = new Map(
    source
      .split(/^export (?=(?:async )?function )/m)
      .slice(1)
      .map((block) => [/function (\w+)/.exec(block)![1]!, block] as const)
  )
  const writers = new Set<string>()
  for (const [name, body] of bodies) {
    const changesRows = /\.(put|bulkPut|add|bulkAdd|update|modify|delete|bulkDelete|commit)\(/
    if (body.includes("workspaceMemberships") && changesRows.test(body)) writers.add(name)
  }
  for (let grew = true; grew;) {
    grew = false
    for (const [name, body] of bodies) {
      if (writers.has(name) || ![...writers].some((writer) => body.includes(`${writer}(`))) continue
      writers.add(name)
      grew = true
    }
  }
  return [...writers]
}

/** Whether `source` calls one of `writers` or opens the table itself. */
function writesMemberships(source: string, writers: readonly string[]): boolean {
  return (
    new RegExp(`\\b(${writers.join("|")})\\(`).test(source) ||
    /\b(getDb\(\)|db)\s*\.workspaceMemberships\b/.test(source)
  )
}

function trackedSources(): string[] {
  const roots = ["app", "cli/src", "components", "hooks", "lib", "stores"]
  const output = execFileSync(
    "git",
    ["ls-files", "--", ...roots.flatMap((root) => [`${root}/**/*.ts`, `${root}/**/*.tsx`])],
    { encoding: "utf8", cwd: process.cwd(), maxBuffer: 64 * 1024 * 1024 }
  )
  return output.split("\n").filter(Boolean)
}

describe("workspaceMemberships producers", () => {
  const writers = membershipWriters(readFileSync(ACCESSOR, "utf8"))

  it("knows the functions that change the table", () => {
    expect(writers).toEqual(
      expect.arrayContaining([
        "putWorkspaceMembership",
        "replaceUserMemberships",
        "replaceWorkspaceRoster",
        "replaceWorkspaceRosters",
        "pruneWorkspaceRosters",
        "removeWorkspaceRoster",
      ])
    )
    expect(writers).not.toContain("listWorkspaceRoster")
    expect(writers).not.toContain("resolvePersonStanding")
  })

  it("would notice a second writer, by accessor or by table, and a writer that is gone", () => {
    expect(writesMemberships("await replaceWorkspaceRosters({ orgId })", writers)).toBe(true)
    expect(writesMemberships("getDb()\n  .workspaceMemberships.put(row)", writers)).toBe(true)
    expect(writesMemberships("const seats = db.workspaceMemberships", writers)).toBe(true)
    expect(writesMemberships("await listWorkspaceRoster(orgId, id)", writers)).toBe(false)
  })

  it("has exactly one production writer, and it is the collaboration pull", () => {
    const files = trackedSources().filter(
      (file) => !EXEMPT.some((pattern) => pattern.test(file)) && existsSync(file)
    )
    // A sweep that scanned nothing also passes an emptiness assertion.
    expect(files.length).toBeGreaterThan(500)
    const callers = files.filter((file) => writesMemberships(readFileSync(file, "utf8"), writers))
    expect(callers).toEqual([AUTHORIZED_WRITER])
  })
})
