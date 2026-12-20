import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import fs from "node:fs"
import os from "node:os"

import {
  execFileAppend,
  execFileBinaryWrite,
  exceedsBinaryWriteLimit,
  MAX_BINARY_WRITE_BYTES,
} from "./file-write.ts"

let TMP: string
before(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-fe-write-"))
})
after(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
})

test("file_append creates and appends", async () => {
  const f = path.join(TMP, "append.txt")
  await execFileAppend({ path: f, content: "first\n", ensureTrailingNewline: false })
  await execFileAppend({ path: f, content: "second", ensureTrailingNewline: true })
  const body = fs.readFileSync(f, "utf-8")
  assert.equal(body, "first\nsecond\n")
})

test("file_binary_write writes base64 payload", async () => {
  const f = path.join(TMP, "bin.dat")
  const data = Buffer.from([1, 2, 3, 4, 5])
  await execFileBinaryWrite({
    path: f,
    data: data.toString("base64"),
    createDirectories: false,
  })
  const got = fs.readFileSync(f)
  assert.deepEqual([...got], [...data])
})

test("file_binary_write rejects malformed base64 without truncating an existing file", async () => {
  const f = path.join(TMP, "preserve.dat")
  const original = Buffer.from([0, 1, 127, 128, 255])
  fs.writeFileSync(f, original)
  for (const data of ["!!!!", "YQ==!", "YWJj!!!!YWJj", "A", "YQ=", "AA=F", "AB==", " \n"]) {
    const r = await execFileBinaryWrite({ path: f, data, createDirectories: false })
    assert.deepEqual(fs.readFileSync(f), original, data)
    assert.equal(r.isError, true, data)
    assert.equal(r._meta?.["cognia/failure"]?.kind, "invalid-args")
    assert.equal(r._meta?.["cognia/failure"]?.effects, "none")
  }
})

test("file_binary_write validates the payload before creating parent directories", async () => {
  const dir = path.join(TMP, "invalid")
  const r = await execFileBinaryWrite({
    path: path.join(dir, "out.bin"),
    data: "YQ==Yg==",
    createDirectories: true,
  })
  assert.equal(fs.existsSync(dir), false)
  assert.equal(r.isError, true)
})

test("file_binary_write accepts line-wrapped and unpadded base64", async () => {
  const f = path.join(TMP, "wrapped.dat")
  for (const data of ["AQID\r\nBAU=", "AQIDBAU", "AQIDBAU="]) {
    const r = await execFileBinaryWrite({ path: f, data, createDirectories: false })
    assert.equal(r.isError, undefined)
    assert.deepEqual([...fs.readFileSync(f)], [1, 2, 3, 4, 5])
  }
})

test("file_binary_write creates parent dirs when asked", async () => {
  const f = path.join(TMP, "nested", "deep", "bin.dat")
  await execFileBinaryWrite({
    path: f,
    data: Buffer.from([9]).toString("base64"),
    createDirectories: true,
  })
  assert.equal(fs.existsSync(f), true)
})

test("exceedsBinaryWriteLimit flags oversized payloads by length alone", () => {
  // Length-based so neither the check nor the test allocates the payload.
  const overLength = Math.ceil((MAX_BINARY_WRITE_BYTES * 4) / 3) + 16
  assert.equal(exceedsBinaryWriteLimit(overLength), true)
  assert.equal(exceedsBinaryWriteLimit(16), false)
  // Exactly at the limit is allowed; one decoded byte over is rejected.
  assert.equal(exceedsBinaryWriteLimit(Math.floor((MAX_BINARY_WRITE_BYTES * 4) / 3)), false)
})
