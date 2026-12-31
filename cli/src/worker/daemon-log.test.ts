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

describe("RotatingLog when its file fails", () => {
  /** Make the next `count` opens of the log fail, the way a full fd table does. */
  function failOpens(count: number) {
    const open = fs.openSync
    let left = count
    return jest.spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof open>) => {
      if (args[0] === file && left > 0) {
        left -= 1
        throw Object.assign(new Error("too many open files"), { code: "EMFILE" })
      }
      return open(...args)
    }) as typeof open)
  }

  afterEach(() => jest.restoreAllMocks())

  it("never touches the file that got its old number", () => {
    const log = new RotatingLog(file, 10)
    log.write("aaaaaaaa\n")
    failOpens(1)
    log.write("bbbb\n")

    // The number the rotation gave back is the next one handed out.
    const unrelated = path.join(dir, "unrelated")
    const fd = fs.openSync(unrelated, "w+")
    fs.writeSync(fd, "mine\n")
    log.write("x\n")
    log.destroy()

    expect(fs.readFileSync(unrelated, "utf8")).toBe("mine\n")
    expect(() => fs.fstatSync(fd)).not.toThrow()
    fs.closeSync(fd)
  })

  it("goes on after the file opens again and says how much is missing", () => {
    const log = new RotatingLog(file, 10)
    log.write("aaaaaaaa\n")
    failOpens(2)
    log.write("bbbb\n")
    log.write("cc\n")
    log.write("dd\n")
    log.destroy()

    const lines = fs.readFileSync(file, "utf8").split("\n")
    expect(JSON.parse(lines[0]!)).toEqual({ at: expect.any(Number), event: "log_lost", bytes: 8 })
    expect(lines.slice(1)).toEqual(["dd", ""])
    expect(fs.readFileSync(`${file}.1`, "utf8")).toBe("aaaaaaaa\n")
  })

  it("closes its file once, however the rotation ends", () => {
    const close = jest.spyOn(fs, "closeSync")
    const log = new RotatingLog(file, 10)
    log.write("aaaaaaaa\n")
    failOpens(1)
    log.write("bbbb\n")
    log.destroy()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it("starts a new line after one the disk cut short", () => {
    const log = new RotatingLog(file)
    // A disk that fills up takes part of the line, then refuses the rest.
    const write = fs.writeSync
    jest
      .spyOn(fs, "writeSync")
      .mockImplementationOnce(((fd: number, data: Buffer) =>
        write(fd, data.subarray(0, 3))) as typeof write)
      .mockImplementationOnce(() => {
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" })
      })
    log.write("first\n")
    log.write("second\n")
    log.destroy()

    const lines = fs.readFileSync(file, "utf8").split("\n")
    expect(lines[0]).toBe("fir")
    expect(JSON.parse(lines[1]!)).toMatchObject({ event: "log_lost", bytes: 6 })
    expect(lines[2]).toBe("second")
  })

  it("keeps its size bound while the previous generation cannot be replaced", () => {
    const log = new RotatingLog(file, 10)
    log.write("aaaaaaaa\n")
    const rename = jest.spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" })
    })
    for (let i = 0; i < 100; i += 1) log.write("bbbb\n")
    expect(fs.statSync(file).size).toBeLessThanOrEqual(10)
    rename.mockRestore()
    log.write("cc\n")
    log.destroy()
    expect(fs.readFileSync(file, "utf8")).toContain('"bytes":500')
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
