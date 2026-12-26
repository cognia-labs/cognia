/**
 * Output sink — the single seam the CLI writes through, so command handlers
 * stay testable (tests pass a capturing sink instead of the real streams).
 */
export interface OutputSink {
  failure?: (failure: import("./errors").CliFailure, exitCode: number) => void
  /** Write to stdout (no implicit newline). */
  write: (text: string) => void
  /**
   * Set when stdout is full: settles once it can take more. Anything that
   * streams an unbounded amount waits for it, or a slow reader makes this
   * process hold the rest.
   */
  drain?: () => Promise<void> | undefined
  /** Write a line to stderr. */
  error: (text: string) => void
  /** Write one JSON object as a line to stdout (JSONL mode). */
  json: (obj: unknown) => void
}

/** Wait for a stream whose last `write` returned false. A closed one has nothing left to take. */
export function writableDrain(
  stream: Pick<NodeJS.WriteStream, "once" | "off" | "writableNeedDrain" | "destroyed">
): Promise<void> | undefined {
  if (!stream.writableNeedDrain || stream.destroyed) return undefined
  return new Promise((resolve) => {
    const done = () => {
      stream.off("drain", done)
      stream.off("close", done)
      resolve()
    }
    stream.once("drain", done)
    stream.once("close", done)
  })
}

export const realOutput: OutputSink = {
  write: (text) => process.stdout.write(text),
  drain: () => writableDrain(process.stdout),
  error: (text) => process.stderr.write(text.endsWith("\n") ? text : text + "\n"),
  json: (obj) => process.stdout.write(JSON.stringify(obj) + "\n"),
}

/** Wrap an OutputSink so structured CLI failures emit machine-readable JSON on stderr. */
export function withJsonFailure(base: OutputSink): OutputSink {
  return {
    ...base,
    failure: (failure, exitCode) => base.error(JSON.stringify({ ok: false, ...failure, exitCode })),
  }
}

/**
 * The sink of a command whose own failures are lines of text, asked for JSON:
 * a failed run ends in one JSON failure on stderr, unless the command already
 * answered in JSON. `live` keeps its lines on stderr as they come (a sign-in
 * link has to be seen while the command waits); otherwise they are held, so
 * stderr is that one object.
 */
export function jsonAnswer(
  base: OutputSink,
  live: boolean
): { out: OutputSink; finish: (exitCode: number) => void } {
  const lines: string[] = []
  let answered = false
  const failing = withJsonFailure(base)
  return {
    out: {
      ...base,
      error: (text) => {
        lines.push(...text.split("\n").filter((line) => line.trim().length > 0))
        if (live) base.error(text)
      },
      json: (value) => {
        answered = true
        base.json(value)
      },
      failure: (failure, exitCode) => {
        answered = true
        failing.failure!(failure, exitCode)
      },
    },
    finish: (exitCode) => {
      if (exitCode !== 0 && !answered) {
        // Printed notices come first, the reason last; a usage block after a
        // reason is its detail.
        const [error, ...details] = live ? lines.slice(-1) : lines
        failing.failure!(
          {
            error: error?.trim() ?? "the command failed",
            ...(details.length > 0 ? { details } : {}),
            cause: exitCode === 2 ? "invalid-request" : "failed",
          },
          exitCode
        )
      } else if (!live) for (const line of lines) base.error(line)
    },
  }
}

/** Emit compact JSONL when `json` is true, or indented JSON otherwise. */
export function emitJson(out: OutputSink, value: unknown, json: boolean): void {
  if (json) out.json(value)
  else out.write(`${JSON.stringify(value, null, 2)}\n`)
}
