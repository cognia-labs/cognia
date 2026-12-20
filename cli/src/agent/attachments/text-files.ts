/**
 * Read a text/code file referenced by `@<path>` and wrap its content in a
 * `<file path="…">` block to fold into the prompt string. Best-effort: a
 * missing/unreadable file returns `{ ok: false }` so the caller can note it.
 * Pure: fs access is injected for unit testing.
 */
import nodeFs from "node:fs"
import path from "node:path"

export const MAX_TEXT_INJECT_BYTES = 256 * 1024

export interface TextFileDeps {
  readFileUtf8?: (absPath: string) => string
  isFile?: (absPath: string) => boolean
}

export type TextFileResult = { ok: true; text: string } | { ok: false }

export function readTextFileBlock(
  ref: string,
  cwd: string,
  deps: TextFileDeps = {}
): TextFileResult {
  const readFileUtf8 = deps.readFileUtf8 ?? ((p: string) => nodeFs.readFileSync(p, "utf8"))
  const isFile =
    deps.isFile ??
    ((p: string) => {
      try {
        return nodeFs.statSync(p).isFile()
      } catch {
        return false
      }
    })

  const abs = path.isAbsolute(ref) ? ref : path.resolve(cwd, ref)
  if (!isFile(abs)) return { ok: false }
  // Fast bounded read on real disk: avoid loading multi-MB text files into RAM
  // only to truncate to 256 KiB.
  if (!deps.readFileUtf8) {
    let fd: number | null = null
    try {
      const stat = nodeFs.statSync(abs)
      if (!stat.isFile()) return { ok: false }
      if (stat.size > MAX_TEXT_INJECT_BYTES) {
        fd = nodeFs.openSync(abs, "r")
        const buf = Buffer.allocUnsafe(MAX_TEXT_INJECT_BYTES)
        let bytesRead = 0
        while (bytesRead < MAX_TEXT_INJECT_BYTES) {
          const n = nodeFs.readSync(
            fd,
            buf,
            bytesRead,
            MAX_TEXT_INJECT_BYTES - bytesRead,
            bytesRead
          )
          if (n <= 0) break
          bytesRead += n
        }
        // Trim any trailing incomplete UTF-8 sequence so we never emit a stray U+FFFD.
        let safeEnd = bytesRead
        let back = 0
        while (back < 3 && safeEnd - 1 - back >= 0 && (buf[safeEnd - 1 - back]! & 0xc0) === 0x80) {
          back += 1
        }
        const leadIdx = safeEnd - 1 - back
        if (leadIdx >= 0) {
          const lead = buf[leadIdx]!
          const expectedLen =
            lead < 0x80
              ? 1
              : (lead & 0xe0) === 0xc0
                ? 2
                : (lead & 0xf0) === 0xe0
                  ? 3
                  : (lead & 0xf8) === 0xf0
                    ? 4
                    : 1
          if (back + 1 < expectedLen) safeEnd = leadIdx
        }
        const kept = buf.subarray(0, safeEnd).toString("utf8")
        return {
          ok: true,
          text: `<file path="${ref}">\n${kept}\n…[truncated ${stat.size - safeEnd} bytes]\n</file>`,
        }
      }
      const content = nodeFs.readFileSync(abs, "utf8")
      return { ok: true, text: `<file path="${ref}">\n${content}\n</file>` }
    } catch {
      return { ok: false }
    } finally {
      if (fd !== null) {
        try {
          nodeFs.closeSync(fd)
        } catch {
          // Ignore close errors.
        }
      }
    }
  }
  let content: string
  try {
    content = readFileUtf8(abs)
  } catch {
    return { ok: false }
  }
  const byteLen = Buffer.byteLength(content, "utf8")
  if (byteLen > MAX_TEXT_INJECT_BYTES) {
    const kept = Buffer.from(content, "utf8").subarray(0, MAX_TEXT_INJECT_BYTES).toString("utf8")
    content = `${kept}\n…[truncated ${byteLen - MAX_TEXT_INJECT_BYTES} bytes]`
  }
  return { ok: true, text: `<file path="${ref}">\n${content}\n</file>` }
}
