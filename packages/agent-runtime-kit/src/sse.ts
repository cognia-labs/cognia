/**
 * Read a `fetch` body as Server-Sent Events.
 *
 * Yields each event's `data:` payload, its lines joined with a line feed.
 * Comments and other fields are ignored: nothing here reconnects, and the
 * JSON-RPC-over-SSE agents in this repo name no events.
 *
 * Shared by the A2A and ACP clients (ADR-0217). The alternative was
 * `EventSource`, and it is not an alternative: it cannot set `Authorization`,
 * the packaged shell's `connect-src` blocks it, and it never sees the
 * configured proxy. Feeding this a body from the host's `AgentFetch` has none
 * of those problems.
 */

/** Collects lines into events. A blank line, and only that, ends one. */
class EventAssembler {
  private data: string[] = []
  private line = ""
  /** The text so far ended in CR: a LF that comes next belongs to it. */
  private afterCr = false

  /**
   * What is left when the stream ends. The specification drops an event without
   * its blank line; a server that closes right after its last write would lose
   * that event every time, so it is kept here.
   */
  finish(): string {
    if (this.line) this.endLine(this.line)
    this.line = ""
    return this.takeEvent()
  }

  *push(text: string): Generator<string> {
    if (!text) return
    let from = this.afterCr && text.startsWith("\n") ? 1 : 0
    this.afterCr = text.endsWith("\r")
    const lineEnd = /\r\n|\r|\n/g
    lineEnd.lastIndex = from
    for (let end = lineEnd.exec(text); end; end = lineEnd.exec(text)) {
      const event = this.endLine(this.line + text.slice(from, end.index))
      this.line = ""
      from = lineEnd.lastIndex
      if (event) yield event
    }
    this.line += text.slice(from)
  }

  private endLine(line: string): string {
    if (line === "") return this.takeEvent()
    if (line === "data") this.data.push("")
    // One leading space is the separator; any further one is content.
    else if (line.startsWith("data:")) this.data.push(line.slice(line[5] === " " ? 6 : 5))
    return ""
  }

  private takeEvent(): string {
    const event = this.data.join("\n")
    this.data = []
    return event
  }
}

/**
 * @param signal Ends the read with its reason, also when the body itself does
 * not follow the signal its request was made with.
 */
export async function* readServerSentEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<string, void, undefined> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const events = new EventAssembler()
  let onAbort: (() => void) | undefined
  const aborted =
    signal &&
    new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason)
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    })
  // The consumer may be between two reads when it happens.
  aborted?.catch(() => undefined)
  try {
    for (;;) {
      const next = reader.read()
      const { value, done } = await (aborted ? Promise.race([aborted, next]) : next)
      if (done) break
      yield* events.push(decoder.decode(value, { stream: true }))
    }
    yield* events.push(decoder.decode())
    const last = events.finish()
    if (last) yield last
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort)
    // A consumer that stops early is done with the connection too.
    const cancelled = reader.cancel().catch(() => undefined)
    // After an abort nobody waits for a source that may never answer.
    if (!signal?.aborted) await cancelled
    reader.releaseLock()
  }
}
