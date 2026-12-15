import { test } from "node:test"
import assert from "node:assert/strict"
import { jsonOutline, projectJson } from "./json-projection.ts"

test("outline aggregates repeated paths by size, limits UTF-8 bytes and ignores excessive depth", () => {
  const data = {
    rows: [
      { id: "小", same: "中文".repeat(10) },
      { id: "小", same: "中文".repeat(10) },
    ],
    other: "x".repeat(92),
    deep: { inner: { more: { fourth: { hidden: { leaf: true } } } } },
    ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => ["字".repeat(32) + i, i])),
  }
  const outline = jsonOutline(data)
  assert.ok(outline.length <= 40)
  assert.ok(Buffer.byteLength(JSON.stringify(outline)) <= 3 * 1024)
  assert.ok(outline.indexOf("rows[].same") >= 0)
  assert.ok(outline.indexOf("rows[].same") < outline.indexOf("other"))
  assert.doesNotMatch(JSON.stringify(outline), /hidden|leaf/)
  assert.deepEqual(jsonOutline(new Array(100_001).fill(1)), [])
})

test("equivalent field spellings match the same row and keep missing aliases distinct", () => {
  const fields = ["rows[].name", '["rows"][]["name"]', "rows[].none", 'rows[]["none"]']
  assert.deepEqual(projectJson({ rows: [{ name: null, other: 1 }] }, fields), {
    value: { rows: [{ name: null }] },
    missing_fields: ["rows[].none", 'rows[]["none"]'],
    truncated_arrays: 0,
  })
})

test("projection keeps row identity, distinguishes missing from null and handles quoted keys", () => {
  const source = { rows: [{ x: null, "a.b": 1 }, { x: false }, { x: "beyond" }], keep: 0 }
  assert.deepEqual(projectJson(source, ["rows[].x", 'rows[]["a.b"]', "missing", "keep"], 2), {
    value: { rows: [{ x: null, "a.b": 1 }, { x: false }], keep: 0 },
    missing_fields: ["missing"],
    truncated_arrays: 1,
  })
  assert.deepEqual(projectJson([[{ name: "a", ignored: true }]], ["[][].name"]).value, [
    [{ name: "a" }],
  ])
  assert.deepEqual(projectJson({ rows: [{ a: 1 }, { b: 2 }] }, ["rows[].b"]).value, {
    rows: [{}, { b: 2 }],
  })
  assert.deepEqual(projectJson([1, 2], [], 1).value, [1])
  assert.deepEqual(projectJson({ rows: [null, { a: [1, 2] }] }, ["rows"], 1).value, {
    rows: [null],
  })
  for (const bad of ["", "a[", "x..y", "a.", ".x", "[x]", "x[*]", "a[]other"]) {
    assert.throws(() => projectJson(source, [bad]), /field path/)
  }
})
