import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { captureProcessOutput, RotatingLog, rotateLog, tailLines } from "./daemon-log"

let dir: string
let file: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-worker-log-"))
  file = path.join(dir, "daemon.log")
})

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe("RotatingLog", () => {
  it("rotates while it runs and keeps one previous generation", () => {
    const log = new RotatingLog(file, 10)
    for (const line of ["aaaa\n", "bbbb\n", "cccc\n", "dddd\n", "eeee\n"]) log.write(line)
    log.destroy()

    expect(fs.readFileSync(file, "utf8")).toBe("eeee\n")
    expect(fs.readFileSync(`${file}.1`, "utf8")).toBe("cccc\ndddd\n")
    expect(fs.readdirSync(dir).sort()).toEqual(["daemon.log", "daemon.log.1"])
  })

  it("counts what an earlier run left in the file", () => {
    fs.writeFileSync(file, "12345678\n")
    const log = new RotatingLog(file, 10)
    log.write("new\n")
    log.destroy()

    expect(fs.readFileSync(file, "utf8")).toBe("new\n")
  })
})

describe("rotateLog", () => {
  it("leaves a missing or empty log alone", () => {
    rotateLog(file)
    fs.writeFileSync(file, "")
    rotateLog(file)
    expect(fs.existsSync(`${file}.1`)).toBe(false)
  })
})

describe("captureProcessOutput", () => {
  it("sends printed output to the log until released", () => {
    const original = process.stderr.write
    const log = new RotatingLog(file)
    const release = captureProcessOutput(log)
    process.stderr.write("from a library\n")
    release()
    log.destroy()

    expect(fs.readFileSync(file, "utf8")).toBe("from a library\n")
    expect(process.stderr.write).toBe(original)
  })
})

describe("tailLines", () => {
  it("returns the last lines of small, empty and missing logs", () => {
    expect(tailLines(file, 5)).toEqual([])
    fs.writeFileSync(file, "")
    expect(tailLines(file, 5)).toEqual([])
    fs.writeFileSync(file, "one\ntwo\nthree\n")
    expect(tailLines(file, 2)).toEqual(["two", "three"])
    expect(tailLines(file, 9)).toEqual(["one", "two", "three"])
    fs.writeFileSync(file, "one\nunfinished")
    expect(tailLines(file, 1)).toEqual(["unfinished"])
    expect(tailLines(file, 0)).toEqual([])
  })

  it("reads only the end of a large log, across characters cut by a chunk", () => {
    const line = "日志".repeat(20)
    fs.writeFileSync(file, `${line}\n`.repeat(50_000))
    const read = jest.spyOn(fs, "readSync")
    try {
      expect(tailLines(file, 1_000)).toEqual(Array(1_000).fill(line))
      const bytes = read.mock.results.reduce((sum, result) => sum + (result.value as number), 0)
      expect(bytes).toBeLessThan(256 * 1024)
    } finally {
      read.mockRestore()
    }
  })

  it("bounds what one unbroken line can cost", () => {
    fs.writeFileSync(file, "x".repeat(6 * 1024 * 1024))
    expect(tailLines(file, 1)[0]!.length).toBeLessThanOrEqual(4 * 1024 * 1024 + 64 * 1024)
  })
})
