import { emitJson, realOutput, withJsonFailure, type OutputSink } from "./output"

function createCaptureSink(): {
  sink: OutputSink
  stdout: string[]
  stderr: string[]
  jsonLines: unknown[]
} {
  const stdout: string[] = []
  const stderr: string[] = []
  const jsonLines: unknown[] = []
  return {
    stdout,
    stderr,
    jsonLines,
    sink: {
      write: (text) => stdout.push(text),
      error: (text) => stderr.push(text),
      json: (obj) => jsonLines.push(obj),
    },
  }
}

describe("cli/src/cli/output", () => {
  it("wraps a sink with withJsonFailure while forwarding write/error/json", () => {
    const { sink, stdout, stderr, jsonLines } = createCaptureSink()
    const wrapped = withJsonFailure(sink)

    wrapped.write("hello")
    wrapped.error("warn")
    wrapped.json({ step: 1 })
    wrapped.failure?.({ error: "boom", cause: "refused", fix: ["retry"] }, 2)

    expect(stdout).toEqual(["hello"])
    expect(jsonLines).toEqual([{ step: 1 }])
    expect(stderr).toHaveLength(2)
    expect(stderr[0]).toBe("warn")
    expect(JSON.parse(stderr[1]!)).toEqual({
      ok: false,
      error: "boom",
      cause: "refused",
      fix: ["retry"],
      exitCode: 2,
    })
  })

  it("emits compact JSONL or indented JSON through emitJson", () => {
    const { sink, stdout, jsonLines } = createCaptureSink()
    const payload = { ok: true, count: 3 }

    emitJson(sink, payload, true)
    expect(jsonLines).toEqual([payload])
    expect(stdout).toEqual([])

    emitJson(sink, payload, false)
    expect(stdout).toEqual([`${JSON.stringify(payload, null, 2)}\n`])
  })

  it("writes newline-terminated lines via realOutput", () => {
    const stdoutSpy = jest.spyOn(process.stdout, "write").mockReturnValue(true)
    const stderrSpy = jest.spyOn(process.stderr, "write").mockReturnValue(true)
    try {
      realOutput.write("raw")
      realOutput.error("err-no-nl")
      realOutput.error("err-with-nl\n")
      realOutput.json({ a: 1 })

      expect(stdoutSpy).toHaveBeenNthCalledWith(1, "raw")
      expect(stdoutSpy).toHaveBeenNthCalledWith(2, '{"a":1}\n')
      expect(stderrSpy).toHaveBeenNthCalledWith(1, "err-no-nl\n")
      expect(stderrSpy).toHaveBeenNthCalledWith(2, "err-with-nl\n")
    } finally {
      stdoutSpy.mockRestore()
      stderrSpy.mockRestore()
    }
  })
})
