/**
 * `/export` controller — write the active session's transcript to a file in the
 * working directory, in markdown / json / jsonl. Reuses the CLI's append-only
 * transcript store as the authoritative source and the pure
 * `transcriptExportChunks` renderer. All fs effects are injectable for tests.
 *
 * `jsonl` and `json` carry the provider conversation once: the last complete
 * checkpoint is expanded in full and earlier rows drop theirs
 * (`lastCheckpointRows`), so the export grows linearly with the conversation.
 * The export is streamed: rows are decoded, serialized and written one at a
 * time into a temporary file that is renamed into place, so memory stays at
 * one row and a failure leaves nothing.
 */
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import {
  iterStoredTranscript,
  realTranscriptFs,
  type TranscriptEntry,
  type TranscriptFs,
} from "../../agent/transcript"
import {
  exportExtension,
  lastCheckpointRows,
  normalizeExportFormat,
  transcriptExportChunks,
} from "../format/export"
import { createCliTranslator, type CliLocale } from "../i18n"
import { errorMessage } from "./shared"
import type { TuiAction } from "../state/types"

export interface ExportDeps {
  dispatch: (action: TuiAction) => void
  /** Config home (`~/.cognia`) — where session transcripts live. */
  home: string
  sessionId: string
  /** Working directory the export file is written into. */
  cwd: string
  /** Language of the notices; the exported document itself is locale-independent. */
  locale?: CliLocale
  /** The session's rows as stored (provider deltas included), pulled lazily
   * while the file is written. Markdown reads them once; json/jsonl read them
   * twice (find the last checkpoint, then write), and both reads must yield
   * the same rows. */
  read?: (home: string, sessionId: string) => Iterable<TranscriptEntry>
  /** Write the export. `chunks` serializes rows as it is iterated; a chunk that
   * throws must leave no file at `absPath`. */
  write?: (absPath: string, chunks: Iterable<string>) => void
  exists?: (absPath: string) => boolean
  /** Explicitly allow overwriting an existing export file with the same name (A16). */
  overwrite?: boolean
  transcriptFs?: TranscriptFs
}

/** Read each transcript file at most once, so both passes of a json/jsonl
 * export see the same rows even if the session appends in between. */
function readEachFileOnce(fsx: TranscriptFs): TranscriptFs {
  const files = new Map<string, string | null>()
  return {
    ...fsx,
    read: (absPath) => {
      if (!files.has(absPath)) files.set(absPath, fsx.read(absPath))
      return files.get(absPath) ?? null
    },
  }
}

function resolveNonClobberingTarget(
  cwd: string,
  baseName: string,
  ext: string,
  exists: (absPath: string) => boolean,
  overwrite: boolean
): string {
  const initial = path.join(cwd, `${baseName}.${ext}`)
  if (overwrite || !exists(initial)) return initial
  for (let suffix = 1; suffix < 10_000; suffix += 1) {
    const candidate = path.join(cwd, `${baseName}-${suffix}.${ext}`)
    if (!exists(candidate)) return candidate
  }
  return path.join(cwd, `${baseName}-${Date.now()}.${ext}`)
}

/** Short rows (markdown, user turns) are batched up to this many characters
 * per write instead of costing a syscall each. */
const WRITE_BATCH_CHARS = 64 * 1024

/**
 * Stream `chunks` into a temporary sibling of `target`, then rename it into
 * place. A chunk that fails to serialize (or a failed write) removes the
 * temporary file and leaves any existing `target` untouched.
 */
function writeChunksAtomically(target: string, chunks: Iterable<string>): void {
  const temporary = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  let fd: number | null = fs.openSync(temporary, "wx")
  try {
    let batch: string[] = []
    let batchChars = 0
    const flush = (descriptor: number) => {
      const bytes = Buffer.from(batch.join(""), "utf8")
      batch = []
      batchChars = 0
      let written = 0
      while (written < bytes.length) {
        written += fs.writeSync(descriptor, bytes, written, bytes.length - written)
      }
    }
    for (const chunk of chunks) {
      batch.push(chunk)
      batchChars += chunk.length
      if (batchChars >= WRITE_BATCH_CHARS) flush(fd)
    }
    flush(fd)
    fs.closeSync(fd)
    fd = null
    fs.renameSync(temporary, target)
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // The original failure is the one worth reporting.
      }
    }
    fs.rmSync(temporary, { force: true })
    throw error
  }
}

export async function exportSession(formatArg: string, deps: ExportDeps): Promise<void> {
  const t = createCliTranslator(deps.locale, "cliUiCommands")
  try {
    const format = normalizeExportFormat(formatArg)
    const transcriptFs = readEachFileOnce(deps.transcriptFs ?? realTranscriptFs)
    const read =
      deps.read ??
      ((home: string, sessionId: string) => iterStoredTranscript(home, sessionId, transcriptFs))
    const stored = () => read(deps.home, deps.sessionId)
    // Markdown shows each row's text only, so it never decodes checkpoints.
    const source = format === "markdown" ? stored() : lastCheckpointRows(stored)
    const rows = source[Symbol.iterator]()
    const first = rows.next()
    if (first.done) {
      deps.dispatch({ type: "NOTICE", message: t("exportEmpty") })
      return
    }
    let count = 0
    const counted = function* (): Generator<TranscriptEntry> {
      for (let row: IteratorResult<TranscriptEntry> = first; !row.done; row = rows.next()) {
        count += 1
        yield row.value
      }
    }
    const ext = exportExtension(format)
    const exists = deps.exists ?? ((p) => (deps.write ? false : fs.existsSync(p)))
    const target = resolveNonClobberingTarget(
      deps.cwd,
      `cognia-export-${deps.sessionId}`,
      ext,
      exists,
      deps.overwrite === true
    )
    const write = deps.write ?? writeChunksAtomically
    write(target, transcriptExportChunks(counted(), format))
    deps.dispatch({
      type: "NOTICE",
      message:
        count === 1 ? t("exportDoneOne", { target }) : t("exportDoneMany", { count, target }),
    })
  } catch (err) {
    deps.dispatch({ type: "NOTICE", message: t("exportFailed", { error: errorMessage(err) }) })
  }
}
