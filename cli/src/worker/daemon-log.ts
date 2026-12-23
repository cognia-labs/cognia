/**
 * The worker daemon's log: a size-bounded writer owned by the daemon process,
 * and a tail reader whose cost follows the lines asked for, not the file.
 */

import fs from "node:fs"
import { Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"

/** A log rotates before it passes this size; one previous generation is kept. */
export const MAX_LOG_BYTES = 8 * 1024 * 1024
/** Most a tail read returns, so one unbroken line cannot fill memory. */
const MAX_TAIL_BYTES = 4 * 1024 * 1024
const TAIL_CHUNK_BYTES = 64 * 1024

/** Move a log to its previous generation. A missing or empty log is left alone. */
export function rotateLog(file: string): void {
  if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) === 0) return
  // Windows cannot rename onto an existing file.
  fs.rmSync(`${file}.1`, { force: true })
  fs.renameSync(file, `${file}.1`)
}

/**
 * Appends to `file`, rotating while it runs. Only the process that owns the
 * daemon profile writes here, so the size it tracks is the file's real size.
 */
export class RotatingLog extends Writable {
  private fd: number
  private size: number

  constructor(
    private readonly file: string,
    private readonly maxBytes = MAX_LOG_BYTES
  ) {
    super({ decodeStrings: true })
    this.fd = fs.openSync(file, "a", 0o600)
    this.size = fs.fstatSync(this.fd).size
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error) => void): void {
    try {
      if (this.size > 0 && this.size + chunk.length > this.maxBytes) this.rotate()
      fs.writeSync(this.fd, chunk)
      this.size += chunk.length
    } catch {
      // A full or read-only disk must not take the worker down with its log.
    }
    done()
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    fs.closeSync(this.fd)
    done(error)
  }

  private rotate(): void {
    fs.closeSync(this.fd)
    try {
      rotateLog(this.file)
    } finally {
      this.fd = fs.openSync(this.file, "a", 0o600)
      this.size = fs.fstatSync(this.fd).size
    }
  }
}

/** Send what this process prints to `log` until the returned function is called. */
export function captureProcessOutput(log: Writable): () => void {
  const streams = [process.stdout, process.stderr] as const
  const originals = streams.map((stream) => stream.write)
  for (const stream of streams) {
    stream.write = ((
      chunk: string | Uint8Array,
      encoding?: BufferEncoding | ((error?: Error | null) => void),
      callback?: (error?: Error | null) => void
    ) => {
      const done = typeof encoding === "function" ? encoding : callback
      return log.write(chunk, typeof encoding === "string" ? encoding : "utf8", done)
    }) as typeof stream.write
  }
  return () => {
    streams.forEach((stream, index) => {
      stream.write = originals[index]!
    })
  }
}

/** The last `count` lines of `file`, read backwards from its end. */
export function tailLines(file: string, count: number): string[] {
  if (count <= 0) return []
  let fd: number
  try {
    fd = fs.openSync(file, "r")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  try {
    const chunks: Buffer[] = []
    let position = fs.fstatSync(fd).size
    let read = 0
    let newlines = 0
    // One newline more than asked for: the last line usually ends with one,
    // and the one before the first wanted line proves that line is whole.
    while (position > 0 && newlines <= count && read < MAX_TAIL_BYTES) {
      const length = Math.min(TAIL_CHUNK_BYTES, position)
      const chunk = Buffer.alloc(length)
      position -= length
      const got = fs.readSync(fd, chunk, 0, length, position)
      const data = chunk.subarray(0, got)
      for (const byte of data) if (byte === 0x0a) newlines += 1
      chunks.unshift(data)
      read += got
    }
    let tail = Buffer.concat(chunks)
    if (position > 0) {
      // The read may have started inside a character; a cut line starts after it.
      let start = 0
      while (start < tail.length && start < 4 && (tail[start]! & 0xc0) === 0x80) start += 1
      tail = tail.subarray(start)
    }
    const lines = new StringDecoder("utf8").write(tail).split("\n")
    if (lines.at(-1) === "") lines.pop()
    return lines.slice(-count)
  } finally {
    fs.closeSync(fd)
  }
}
