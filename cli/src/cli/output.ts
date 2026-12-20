/**
 * Output sink — the single seam the CLI writes through, so command handlers
 * stay testable (tests pass a capturing sink instead of the real streams).
 */
export interface OutputSink {
  failure?: (failure: import("./errors").CliFailure, exitCode: number) => void
  /** Write to stdout (no implicit newline). */
  write: (text: string) => void
  /** Write a line to stderr. */
  error: (text: string) => void
  /** Write one JSON object as a line to stdout (JSONL mode). */
  json: (obj: unknown) => void
}

export const realOutput: OutputSink = {
  write: (text) => process.stdout.write(text),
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

/** Emit compact JSONL when `json` is true, or indented JSON otherwise. */
export function emitJson(out: OutputSink, value: unknown, json: boolean): void {
  if (json) out.json(value)
  else out.write(`${JSON.stringify(value, null, 2)}\n`)
}
