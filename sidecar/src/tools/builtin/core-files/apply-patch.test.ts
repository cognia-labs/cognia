import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import os from "node:os"
import fsp from "node:fs/promises"
import { createPatch } from "diff"

import {
  createApplyPatchTool,
  disposeSessionPartialRecoveries,
  getPartialPatchRecovery,
  listPartialPatchRecoveries,
  restorePartialPatch,
  restorePartialPatchForSession,
  type PatchPartialReport,
} from "./apply-patch.ts"
import { createReadTracker } from "../../state/read-tracker.ts"
import { asCallable } from "../../../../test-support/tool-result.ts"

const BOM = String.fromCharCode(0xfeff)

function textOf(result: { content: unknown[] }): string {
  return result.content.map((b) => (b as { text?: string }).text).join("\n")
}

async function tmp() {
  return fsp.mkdtemp(path.join(os.tmpdir(), "ap-"))
}

test("applies a single-file modification (round-trip) after a prior read", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const abs = path.join(dir, "foo.txt")
    await fsp.writeFile(abs, "a\nb\nc\n")
    tracker.record(abs, await fsp.stat(abs))
    const patch = createPatch("foo.txt", "a\nb\nc\n", "a\nB\nc\n")
    const res = await tool.handler({ patch }, {})
    assert.match(textOf(res), /Applied patch to 1 file/)
    assert.equal(await fsp.readFile(abs, "utf-8"), "a\nB\nc\n")
    // The post-write stat is recorded so a follow-up edit doesn't trip the gate.
    assert.equal(tracker.hasRead(abs), true)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("modifying an existing file requires a prior read (nothing written)", async () => {
  const dir = await tmp()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: createReadTracker() }))
  try {
    const abs = path.join(dir, "foo.txt")
    await fsp.writeFile(abs, "a\nb\nc\n")
    const patch = createPatch("foo.txt", "a\nb\nc\n", "a\nB\nc\n")
    const res = await tool.handler({ patch }, {})
    assert.equal(res.isError, true)
    assert.match(textOf(res), /has not been read/)
    assert.match(textOf(res), /No changes were written/)
    assert.equal(await fsp.readFile(abs, "utf-8"), "a\nb\nc\n")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("creates a new file from a /dev/null source hunk", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const patch = ["--- /dev/null", "+++ new.txt", "@@ -0,0 +1,2 @@", "+hello", "+world", ""].join(
      "\n"
    )
    const res = await tool.handler({ patch }, {})
    assert.match(textOf(res), /created/)
    const abs = path.join(dir, "new.txt")
    const body = await fsp.readFile(abs, "utf-8")
    assert.match(body, /hello/)
    assert.match(body, /world/)
    assert.equal(tracker.hasRead(abs), true)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("refuses to create over an existing file", async () => {
  const dir = await tmp()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: createReadTracker() }))
  try {
    const abs = path.join(dir, "exists.txt")
    await fsp.writeFile(abs, "original\n")
    const patch = ["--- /dev/null", "+++ exists.txt", "@@ -0,0 +1,1 @@", "+new", ""].join("\n")
    const res = await tool.handler({ patch }, {})
    assert.equal(res.isError, true)
    assert.match(textOf(res), /refusing to create over an existing file/)
    assert.equal(await fsp.readFile(abs, "utf-8"), "original\n")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("deletes a file via a /dev/null target hunk (after a read)", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const abs = path.join(dir, "old.txt")
    await fsp.writeFile(abs, "hello\nworld\n")
    tracker.record(abs, await fsp.stat(abs))
    const patch = ["--- old.txt", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-hello", "-world", ""].join(
      "\n"
    )
    const res = await tool.handler({ patch }, {})
    assert.match(textOf(res), /deleted/)
    await assert.rejects(fsp.stat(abs))
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("is atomic across files: a failing hunk writes nothing", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const absA = path.join(dir, "a.txt")
    const absB = path.join(dir, "b.txt")
    await fsp.writeFile(absA, "a1\na2\n")
    await fsp.writeFile(absB, "b1\nb2\n")
    tracker.record(absA, await fsp.stat(absA))
    tracker.record(absB, await fsp.stat(absB))
    const good = createPatch("a.txt", "a1\na2\n", "a1\nA2\n")
    // A hunk whose context does NOT match b.txt's real content.
    const bad = ["--- b.txt", "+++ b.txt", "@@ -1,2 +1,2 @@", "-NOPE", "+changed", " b2", ""].join(
      "\n"
    )
    const res = await tool.handler({ patch: `${good}\n${bad}` }, {})
    assert.equal(res.isError, true)
    assert.match(textOf(res), /does not apply cleanly/)
    // Neither file changed — the good hunk was rolled back (never committed).
    assert.equal(await fsp.readFile(absA, "utf-8"), "a1\na2\n")
    assert.equal(await fsp.readFile(absB, "utf-8"), "b1\nb2\n")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("preserves BOM and CRLF on modify", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const abs = path.join(dir, "crlf.txt")
    await fsp.writeFile(abs, `${BOM}a\r\nb\r\nc\r\n`)
    tracker.record(abs, await fsp.stat(abs))
    // Patch authored against the LF-normalized view (mirrors how the model sees it).
    const patch = createPatch("crlf.txt", "a\nb\nc\n", "a\nB\nc\n")
    const res = await tool.handler({ patch }, {})
    assert.match(textOf(res), /updated/)
    assert.equal(await fsp.readFile(abs, "utf-8"), `${BOM}a\r\nB\r\nc\r\n`)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("rejects an empty / unparseable patch", async () => {
  const dir = await tmp()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: createReadTracker() }))
  try {
    const res = await tool.handler({ patch: "not a diff at all" }, {})
    assert.equal(res.isError, true)
    assert.match(textOf(res), /missing a target file path|no file patches found/)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("surfaces LSP diagnostics after a successful patch", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const lspResolver = {
    getDiagnostics: async () => [
      { severity: 1, range: { start: { line: 1, character: 0 } }, message: "boom" },
    ],
  }
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker, lspResolver }))
  try {
    const abs = path.join(dir, "foo.txt")
    await fsp.writeFile(abs, "a\nb\nc\n")
    tracker.record(abs, await fsp.stat(abs))
    const patch = createPatch("foo.txt", "a\nb\nc\n", "a\nB\nc\n")
    const res = await tool.handler({ patch }, {})
    assert.match(textOf(res), /Diagnostics after write/)
    assert.match(textOf(res), /boom/)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("fuzzy-rescues a hunk whose context drifted past strict apply", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const abs = path.join(dir, "f.txt")
    // Disk has a 4-space-indented context line; the patch was authored against a
    // 2-space version — strict applyPatch rejects the drift, the rescue accepts it.
    await fsp.writeFile(abs, "alpha\n    beta\ngamma\n")
    tracker.record(abs, await fsp.stat(abs))
    const patch = createPatch("f.txt", "alpha\n  beta\ngamma\n", "alpha\n  beta\nGAMMA\n")
    const res = await tool.handler({ patch }, {})
    assert.match(textOf(res), /Applied patch to 1 file/)
    const out = await fsp.readFile(abs, "utf-8")
    assert.match(out, /GAMMA/)
    assert.doesNotMatch(out, /gamma/)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("refuses to rescue when the hunk context is nowhere in the file (nothing written)", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const abs = path.join(dir, "f.txt")
    await fsp.writeFile(abs, "alpha\nbeta\n")
    tracker.record(abs, await fsp.stat(abs))
    // Removes a line that does not exist on disk — neither strict nor fuzzy can match.
    const patch = ["--- f.txt", "+++ f.txt", "@@ -1,1 +1,1 @@", "-zeta", "+ZETA", ""].join("\n")
    const res = await tool.handler({ patch }, {})
    assert.equal(res.isError, true)
    assert.match(textOf(res), /does not apply cleanly/)
    assert.equal(await fsp.readFile(abs, "utf-8"), "alpha\nbeta\n")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("preserves CRLF + BOM through a fuzzy-rescued hunk", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const abs = path.join(dir, "f.txt")
    // CRLF + BOM on disk, with a trailing-space drift on the context line.
    await fsp.writeFile(abs, `${BOM}a\r\nbeta \r\nc\r\n`)
    tracker.record(abs, await fsp.stat(abs))
    const patch = createPatch("f.txt", "a\nbeta\nc\n", "a\nbeta\nC\n")
    const res = await tool.handler({ patch }, {})
    assert.match(textOf(res), /Applied patch to 1 file/)
    const out = await fsp.readFile(abs, "utf-8")
    assert.equal(out[0], BOM)
    assert.match(out, /\r\n/)
    assert.match(out, /C\r\n/)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("rejects a create patch with no hunk instead of writing an empty file", async () => {
  // LC-05: `--- /dev/null` / `+++ x` with bare `+` lines and no `@@` header.
  const dir = await tmp()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: createReadTracker() }))
  try {
    const res = await tool.handler({ patch: "--- /dev/null\n+++ bad.txt\n+hello\n" }, {})
    assert.equal(res.isError, true)
    assert.equal(res._meta?.["cognia/failure"]?.kind, "invalid-args")
    assert.equal(res._meta?.["cognia/failure"]?.effects, "none")
    assert.match(textOf(res), /has no hunk/)
    assert.match(textOf(res), /No changes were written/)
    await assert.rejects(fsp.stat(path.join(dir, "bad.txt")), { code: "ENOENT" })
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("a commit failure reports partial effects instead of claiming rollback", async (t) => {
  const dir = await tmp()
  const write = fsp.writeFile.bind(fsp)
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: createReadTracker() }))
  try {
    t.mock.method(fsp, "writeFile", async (...args: Parameters<typeof fsp.writeFile>) => {
      if (String(args[0]).endsWith("second.txt"))
        throw Object.assign(new Error("read-only file system"), { code: "EROFS" })
      return write(...args)
    })
    const patch = [
      "--- /dev/null",
      "+++ first.txt",
      "@@ -0,0 +1 @@",
      "+first",
      "--- /dev/null",
      "+++ second.txt",
      "@@ -0,0 +1 @@",
      "+second",
      "",
    ].join("\n")
    const res = await tool.handler({ patch }, {})
    assert.equal(res.isError, true)
    assert.equal(res._meta?.["cognia/failure"]?.effects, "partial")
    assert.equal(res._meta?.["cognia/failure"]?.kind, "permission-denied")
    assert.equal(res._meta?.["cognia/failure"]?.retryable, false)
    assert.match(textOf(res), /first\.txt/)
    assert.match(textOf(res), /second\.txt/)
    assert.doesNotMatch(textOf(res), /No changes were written/)
    assert.equal(await fsp.readFile(path.join(dir, "first.txt"), "utf8"), "first\n")
  } finally {
    t.mock.restoreAll()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("rejects a modify patch whose bare `@@` line parsed to no hunk", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const abs = path.join(dir, "edit.txt")
    await fsp.writeFile(abs, "old\n")
    tracker.record(abs, await fsp.stat(abs))
    const res = await tool.handler({ patch: "--- edit.txt\n+++ edit.txt\n@@\n-old\n+new\n" }, {})
    assert.equal(res.isError, true)
    assert.match(textOf(res), /has no hunk/)
    assert.equal(await fsp.readFile(abs, "utf-8"), "old\n")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("rejects a modify patch that applies but changes nothing", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const abs = path.join(dir, "same.txt")
    await fsp.writeFile(abs, "a\nb\n")
    tracker.record(abs, await fsp.stat(abs))
    const patch = "--- same.txt\n+++ same.txt\n@@ -1,2 +1,2 @@\n a\n b\n"
    const res = await tool.handler({ patch }, {})
    assert.equal(res.isError, true)
    assert.match(textOf(res), /makes no change/)
    assert.equal(await fsp.readFile(abs, "utf-8"), "a\nb\n")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("a standard creation hunk still writes its content", async () => {
  const dir = await tmp()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: createReadTracker() }))
  try {
    const res = await tool.handler(
      { patch: "--- /dev/null\n+++ good.txt\n@@ -0,0 +1 @@\n+hello\n" },
      {}
    )
    assert.match(textOf(res), /Applied patch to 1 file/)
    assert.equal(await fsp.readFile(path.join(dir, "good.txt"), "utf-8"), "hello\n")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

// ---- Item 1: Concurrent patch safety & optimistic baseline checks ----------

test("concurrent apply_patch calls on the same file never silently lose changes", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const abs = path.join(dir, "shared.txt")
    const original = "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n"
    await fsp.writeFile(abs, original)
    tracker.record(abs, await fsp.stat(abs))

    const patchA = createPatch(
      "shared.txt",
      original,
      "LINE1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n"
    )
    const patchB = createPatch(
      "shared.txt",
      original,
      "line1\nline2\nline3\nline4\nline5\nline6\nline7\nLINE8\n"
    )

    const [resA, resB] = await Promise.all([
      tool.handler({ patch: patchA }, {}),
      tool.handler({ patch: patchB }, {}),
    ])
    assert.ok(!resA.isError, textOf(resA))
    assert.ok(!resB.isError, textOf(resB))
    const finalContent = await fsp.readFile(abs, "utf-8")
    assert.equal(finalContent, "LINE1\nline2\nline3\nline4\nline5\nline6\nline7\nLINE8\n")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("concurrent conflicting apply_patch calls reject the stale second patch instead of clobbering", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const abs = path.join(dir, "race.txt")
    const original = "alpha\nbeta\ngamma\n"
    await fsp.writeFile(abs, original)
    tracker.record(abs, await fsp.stat(abs))

    // Preview to obtain the baseline version, then fire two patches guarded by it.
    const previewRes = await tool.handler(
      { patch: createPatch("race.txt", original, "ALPHA\nbeta\ngamma\n"), dry_run: true },
      {}
    )
    const preview = JSON.parse(textOf(previewRes)) as {
      expectedVersions: Record<string, string>
    }

    const patchA = createPatch("race.txt", original, "ALPHA\nbeta\ngamma\n")
    const patchB = createPatch("race.txt", original, "alpha\nbeta\nGAMMA\n")

    const [resA, resB] = await Promise.all([
      tool.handler({ patch: patchA, expected_versions: preview.expectedVersions }, {}),
      tool.handler({ patch: patchB, expected_versions: preview.expectedVersions }, {}),
    ])

    // Exactly one succeeds and the second fails cleanly with a version conflict.
    const successes = [resA, resB].filter((r) => !r.isError)
    const failures = [resA, resB].filter((r) => r.isError)
    assert.equal(successes.length, 1)
    assert.equal(failures.length, 1)
    assert.match(textOf(failures[0]!), /version conflict/)
    assert.equal(failures[0]!._meta?.["cognia/failure"]?.effects, "none")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

// ---- Item 2: Duplicate target merging & semantic conflict rejection --------

test("merges multiple non-overlapping sections targeting the same file (including path aliases)", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const abs = path.join(dir, "multi.txt")
    await fsp.writeFile(abs, "a\nb\nc\nd\ne\nf\n")
    tracker.record(abs, await fsp.stat(abs))

    const patch = [
      "--- a/multi.txt",
      "+++ b/multi.txt",
      "@@ -1,2 +1,3 @@",
      " a",
      "+a-extra",
      " b",
      "--- ./multi.txt",
      "+++ ./multi.txt",
      "@@ -5,2 +5,2 @@",
      " e",
      "-f",
      "+F",
      "",
    ].join("\n")

    const res = await tool.handler({ patch }, {})
    assert.ok(!res.isError, textOf(res))
    assert.match(textOf(res), /Applied patch to 1 file/)
    assert.equal(await fsp.readFile(abs, "utf-8"), "a\na-extra\nb\nc\nd\ne\nF\n")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("rejects overlapping hunks or conflicting actions for the same file before writing anything", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const absA = path.join(dir, "a.txt")
    const absB = path.join(dir, "b.txt")
    await fsp.writeFile(absA, "1\n2\n3\n")
    await fsp.writeFile(absB, "x\ny\nz\n")
    tracker.record(absA, await fsp.stat(absA))
    tracker.record(absB, await fsp.stat(absB))

    // Overlapping hunks on b.txt after a valid edit on a.txt.
    const overlapping = [
      createPatch("a.txt", "1\n2\n3\n", "1\nTWO\n3\n"),
      "--- b.txt",
      "+++ b.txt",
      "@@ -1,2 +1,2 @@",
      "-x",
      "+X",
      " y",
      "--- b.txt",
      "+++ b.txt",
      "@@ -2,2 +2,2 @@",
      " y",
      "-z",
      "+Z",
      "",
    ].join("\n")
    const res1 = await tool.handler({ patch: overlapping }, {})
    assert.equal(res1.isError, true)
    assert.equal(res1._meta?.["cognia/failure"]?.effects, "none")
    assert.match(textOf(res1), /overlapping hunks/)
    assert.equal(await fsp.readFile(absA, "utf-8"), "1\n2\n3\n")
    assert.equal(await fsp.readFile(absB, "utf-8"), "x\ny\nz\n")

    // Conflicting modify + delete on b.txt.
    const mixedAction = [
      createPatch("b.txt", "x\ny\nz\n", "X\ny\nz\n"),
      "--- b.txt",
      "+++ /dev/null",
      "@@ -1,3 +0,0 @@",
      "-x",
      "-y",
      "-z",
      "",
    ].join("\n")
    const res2 = await tool.handler({ patch: mixedAction }, {})
    assert.equal(res2.isError, true)
    assert.equal(res2._meta?.["cognia/failure"]?.effects, "none")
    assert.match(textOf(res2), /conflicting patch sections/)
    assert.equal(await fsp.readFile(absB, "utf-8"), "x\ny\nz\n")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

// ---- Item 3: Partial commit structured report & version-checked recovery ---

test("partial commit failure records recoverable metadata and version-checked restore protects later edits", async (t) => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const write = fsp.writeFile.bind(fsp)
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const absFirst = path.join(dir, "first.txt")
    const absSecond = path.join(dir, "second.txt")
    const absThird = path.join(dir, "third.txt")
    await fsp.writeFile(absFirst, "v1\n")
    await fsp.writeFile(absSecond, "s1\n")
    await fsp.writeFile(absThird, "t1\n")
    tracker.record(absFirst, await fsp.stat(absFirst))
    tracker.record(absSecond, await fsp.stat(absSecond))
    tracker.record(absThird, await fsp.stat(absThird))

    t.mock.method(fsp, "writeFile", async (...args: Parameters<typeof fsp.writeFile>) => {
      if (String(args[0]).endsWith("second.txt"))
        throw Object.assign(new Error("read-only file system"), { code: "EROFS" })
      return write(...args)
    })

    const patch = [
      createPatch("first.txt", "v1\n", "v2\n"),
      createPatch("second.txt", "s1\n", "s2\n"),
      createPatch("third.txt", "t1\n", "t2\n"),
    ].join("\n")
    const res = await tool.handler({ patch }, {})
    t.mock.restoreAll()

    assert.equal(res.isError, true)
    assert.equal(res._meta?.["cognia/failure"]?.effects, "partial")
    const report = res._meta?.["cognia/patchPartial"] as PatchPartialReport | undefined
    assert.ok(report?.recoveryId, "expected a recovery snapshot id")
    assert.equal(report.written.length, 1)
    assert.equal(report.written[0]!.path, absFirst)
    assert.equal(report.written[0]!.recoverable, true)
    assert.equal(report.failed.path, absSecond)
    assert.deepEqual(
      report.pending.map((p) => p.path),
      [absThird]
    )

    // Case A: User modifies first.txt after the partial failure — restore MUST NOT clobber it.
    await fsp.writeFile(absFirst, "user-edit\n")
    const conflictOutcomes = await restorePartialPatch(report.recoveryId!, { readTracker: tracker })
    assert.equal(conflictOutcomes.length, 1)
    assert.equal(conflictOutcomes[0]!.status, "conflict")
    assert.equal(await fsp.readFile(absFirst, "utf-8"), "user-edit\n")
    // Recovery snapshot remains available until all files are restored.
    assert.ok(getPartialPatchRecovery(report.recoveryId!))

    // Case B: When file still matches the post-patch version, restore cleanly puts back v1.
    await fsp.writeFile(absFirst, "v2\n")
    const restoredOutcomes = await restorePartialPatch(report.recoveryId!, { readTracker: tracker })
    assert.equal(restoredOutcomes.length, 1)
    assert.equal(restoredOutcomes[0]!.status, "restored")
    assert.equal(await fsp.readFile(absFirst, "utf-8"), "v1\n")
    assert.equal(getPartialPatchRecovery(report.recoveryId!), null)
  } finally {
    t.mock.restoreAll()
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

// ---- Item 4: Dry-run preview -----------------------------------------------

test("dry_run validates and previews targets and expectedVersions without writing files", async () => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  try {
    const absExisting = path.join(dir, "existing.txt")
    const absNew = path.join(dir, "created.txt")
    await fsp.writeFile(absExisting, "a\nb\n")
    tracker.record(absExisting, await fsp.stat(absExisting))

    const patch = [
      createPatch("existing.txt", "a\nb\n", "a\nB\n"),
      "--- /dev/null",
      "+++ created.txt",
      "@@ -0,0 +1,2 @@",
      "+hello",
      "+world",
      "",
    ].join("\n")

    const previewRes = await tool.handler({ patch, dry_run: true }, {})
    assert.ok(!previewRes.isError, textOf(previewRes))
    const preview = JSON.parse(textOf(previewRes)) as {
      dryRun: boolean
      canApply: boolean
      fileCount: number
      files: Array<{
        path: string
        action: string
        added: number
        removed: number
        baseVersion: string | null
        nextVersion: string | null
      }>
      expectedVersions: Record<string, string>
    }
    assert.equal(preview.dryRun, true)
    assert.equal(preview.canApply, true)
    assert.equal(preview.fileCount, 2)
    assert.equal(preview.files[0]!.action, "modify")
    assert.ok(preview.files[0]!.baseVersion)
    assert.equal(preview.files[1]!.action, "create")
    assert.equal(preview.files[1]!.baseVersion, null)
    assert.equal(preview.expectedVersions[absNew], "absent")

    // Zero disk writes occurred during dry_run.
    assert.equal(await fsp.readFile(absExisting, "utf-8"), "a\nb\n")
    await assert.rejects(fsp.stat(absNew), { code: "ENOENT" })

    // Applying with the preview's expectedVersions succeeds when files did not change.
    const commitRes = await tool.handler({ patch, expected_versions: preview.expectedVersions }, {})
    assert.ok(!commitRes.isError, textOf(commitRes))
    assert.equal(await fsp.readFile(absExisting, "utf-8"), "a\nB\n")
    assert.equal(await fsp.readFile(absNew, "utf-8"), "hello\nworld\n")
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("partial recoveries enforce session ownership, prune restored files on retry, and clean up on dispose", async (t) => {
  const dir = await tmp()
  const tracker = createReadTracker()
  const tool = asCallable(
    createApplyPatchTool({
      cwd: dir,
      readTracker: tracker,
      sessionId: "exec-owner",
      delivery: { sessionId: "conv-owner" },
    })
  )
  try {
    const absA = path.join(dir, "a.txt")
    const absB = path.join(dir, "b.txt")
    const absC = path.join(dir, "c.txt")
    await fsp.writeFile(absA, "a1\n")
    await fsp.writeFile(absB, "b1\n")
    await fsp.writeFile(absC, "c1\n")
    tracker.record(absA, await fsp.stat(absA))
    tracker.record(absB, await fsp.stat(absB))
    tracker.record(absC, await fsp.stat(absC))

    const realWriteFile = fsp.writeFile.bind(fsp)
    t.mock.method(fsp, "writeFile", async (...args: Parameters<typeof fsp.writeFile>) => {
      if (String(args[0]) === absC) throw new Error("EIO on c.txt")
      return realWriteFile(...args)
    })

    const patch = [
      createPatch("a.txt", "a1\n", "a2\n"),
      createPatch("b.txt", "b1\n", "b2\n"),
      createPatch("c.txt", "c1\n", "c2\n"),
    ].join("\n")
    const res = await tool.handler({ patch }, {})
    t.mock.restoreAll()

    const report = res._meta?.["cognia/patchPartial"] as PatchPartialReport | undefined
    assert.ok(report?.recoveryId)
    const id = report!.recoveryId!

    // Visible to owning conversation/executor session, invisible to other sessions.
    assert.equal(
      listPartialPatchRecoveries("conv-owner").some((r) => r.recoveryId === id),
      true
    )
    assert.equal(
      listPartialPatchRecoveries("other-session").some((r) => r.recoveryId === id),
      false
    )

    // Cross-session restore is forbidden.
    const forbidden = await restorePartialPatchForSession("other-session", id)
    assert.equal(forbidden.ok, false)
    assert.equal(forbidden.error, "forbidden")

    // User edits b.txt while a.txt remains untouched. First restore reverts a.txt
    // and reports conflict on b.txt, pruning a.txt so a retry only touches b.txt.
    await fsp.writeFile(absB, "user-edit-b\n")
    const first = await restorePartialPatchForSession("conv-owner", id)
    assert.equal(first.ok, true)
    assert.equal(await fsp.readFile(absA, "utf-8"), "a1\n")
    assert.equal(await fsp.readFile(absB, "utf-8"), "user-edit-b\n")
    assert.equal(first.outcomes.find((o) => o.path === absA)?.status, "restored")
    assert.equal(first.outcomes.find((o) => o.path === absB)?.status, "conflict")
    assert.equal(getPartialPatchRecovery(id)?.length, 1)

    // After user puts back post-patch content on b.txt, retry restores b.txt cleanly
    // without false-conflicting on already-restored a.txt.
    await fsp.writeFile(absB, "b2\n")
    const second = await restorePartialPatchForSession("conv-owner", id)
    assert.equal(second.ok, true)
    assert.equal(second.outcomes.length, 1)
    assert.equal(second.outcomes[0]!.path, absB)
    assert.equal(second.outcomes[0]!.status, "restored")
    assert.equal(await fsp.readFile(absB, "utf-8"), "b1\n")
    assert.equal(getPartialPatchRecovery(id), null)

    // Disposing a session clears any lingering partial recoveries it owns.
    disposeSessionPartialRecoveries("exec-owner")
    assert.equal(listPartialPatchRecoveries("conv-owner").length, 0)
  } finally {
    t.mock.restoreAll()
    disposeSessionPartialRecoveries("exec-owner")
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test("preflight and commit reject invalid old content and existing directories before writing", async (t) => {
  const dir = await tmp()
  t.after(() => fsp.rm(dir, { recursive: true, force: true }))
  const tracker = createReadTracker()
  const tool = asCallable(createApplyPatchTool({ cwd: dir, readTracker: tracker }))
  const abs = path.join(dir, "old")
  const original = "start\nvalue +20\nend\n"
  await fsp.writeFile(abs, original)
  tracker.record(abs, await fsp.stat(abs))
  await fsp.mkdir(path.join(dir, "folder"))
  const first = "--- /dev/null\n+++ first\n@@ -0,0 +1 @@\n+new\n"
  for (const bad of [
    "--- old\n+++ /dev/null\n@@ -1 +0,0 @@\n-start\n",
    "--- old\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-start\n-wrong\n-end\n",
    "--- old\n+++ /dev/null\n@@ -1,4 +0,0 @@\n-start\n-value +20\n-end\n-extra\n",
    createPatch("old", "start\nvalue +10\nend\n", "new\n"),
    "--- old\n+++ old\n@@ -2 +2 @@\n-value +2\n+new\n",
    "--- /dev/null\n+++ folder\n@@ -0,0 +1 @@\n+new\n",
  ]) {
    for (const dry_run of [true, false]) {
      const result = await tool.handler({ patch: first + bad, dry_run }, {})
      assert.equal(result.isError, true, bad)
      assert.equal(await fsp.readFile(abs, "utf8"), original)
      await assert.rejects(fsp.stat(path.join(dir, "first")), { code: "ENOENT" })
    }
  }
})

test("patch diagnostics run concurrently after commit with bounded fanout", async (t) => {
  const dir = await tmp()
  t.after(() => fsp.rm(dir, { recursive: true, force: true }))
  let active = 0,
    max = 0,
    calls = 0
  const tool = asCallable(
    createApplyPatchTool({
      cwd: dir,
      lspResolver: {
        async getDiagnostics() {
          calls++
          max = Math.max(max, ++active)
          await new Promise((resolve) => setTimeout(resolve, 10))
          active--
          return []
        },
      },
    })
  )
  const patch = Array.from(
    { length: 8 },
    (_, i) => "--- /dev/null\n+++ f" + i + "\n@@ -0,0 +1 @@\n+x\n"
  ).join("")
  const result = await tool.handler({ patch }, {})
  assert.ok(!result.isError, textOf(result))
  assert.equal(calls, 8)
  assert.ok(max > 1 && max <= 4)
})
