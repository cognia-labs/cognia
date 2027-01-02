import test from "node:test"
import assert from "node:assert/strict"

import type { Coverage } from "@cognia/code-index"

import { coverageNotes, gapsNote } from "./notes.ts"

const coverage = (over: Partial<Coverage> = {}): Coverage => ({
  building: false,
  unchecked: false,
  stale: [],
  files: { indexed: 10, pending: 0, skipped: 0, incomplete: 0 },
  failure: null,
  ...over,
})

test("a complete index has nothing to add to an answer", () => {
  assert.deepEqual(coverageNotes(coverage()), [])
  assert.equal(gapsNote(coverage()), null)
})

test("each way an answer can be incomplete is said, with what to do about it", () => {
  const files = { indexed: 1_200, pending: 800, skipped: 1, incomplete: 2 }
  const [building] = coverageNotes(coverage({ building: true, unchecked: true, files }))
  assert.match(building!, /still being built \(1,200 of 2,000 files so far\).*ask again/)
  assert.equal(coverageNotes(coverage({ building: true, unchecked: true, files })).length, 1)
  assert.match(coverageNotes(coverage({ unchecked: true }))[0]!, /still being compared/)
  assert.match(coverageNotes(coverage({ failure: "disk full" }))[0]!, /failed: disk full/)
  assert.equal(
    gapsNote(coverage({ files })),
    "Not covered: 1 file left out (too large or unreadable), 2 files with parts the parser could not read."
  )
})

test("changed files are named, up to a number", () => {
  const stale = Array.from({ length: 12 }, (_, at) => `f${at}.ts`)
  assert.match(coverageNotes(coverage({ stale }))[0]!, /f0\.ts.*f9\.ts and 2 more\.$/)
  assert.match(coverageNotes(coverage({ stale: ["a.ts"] }))[0]!, /current content: a\.ts\.$/)
})
