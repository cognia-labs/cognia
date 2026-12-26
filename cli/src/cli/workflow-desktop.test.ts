/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"

import type { OutputSink } from "./output"
import { desktopBinding, mapDesktopFrame, openDesktopPipe } from "./workflow-desktop"

const shell = { sessionId: "c", squadId: "t" }
const host = { sessionId: "private", squadId: "team" }
test("rejects a team without members and a mismatched session", () => {
  const binding = {
    ...shell,
    kind: "bind",
    squad: true,
    team: {
      name: "Check",
      objective: "Compare",
      members: [{ name: "One", task: "Read", instructions: "Read only" }],
    },
  }
  expect(desktopBinding.parse(binding)).toEqual(binding)
  expect(() =>
    desktopBinding.parse({ ...binding, team: { ...binding.team, members: [] } })
  ).toThrow()
  expect(() =>
    desktopBinding.parse({
      ...binding,
      team: { ...binding.team, objective: "Email user@example.com" },
    })
  ).toThrow()
  expect(() => desktopBinding.parse({ sessionId: "../", kind: "bind", squad: false })).toThrow()
  expect(() => mapDesktopFrame({ kind: "turn", sessionId: "another" }, shell, host)).toThrow()
  expect(() => mapDesktopFrame({ kind: "turn", ...shell }, shell, { sessionId: "other" })).toThrow()
})
test("maps both the stream and its Squad card without changing model content", () => {
  const msg = {
    parts: [
      { type: "squad-run", squadId: "team", runId: "r" },
      { type: "text", text: "private" },
    ],
  }
  expect(
    mapDesktopFrame({ ...host, kind: "transcript", messages: [msg] }, host, shell)
  ).toMatchObject({
    ...shell,
    messages: [{ parts: [{ squadId: "t", runId: "r" }, { text: "private" }] }],
  })
  expect(msg.parts[0].squadId).toBe("team")
})

describe("the desktop's pipe", () => {
  const frame = (text: string) =>
    JSON.stringify({ kind: "turn", sessionId: "c", squadId: undefined, text }) + "\n"
  const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!
  let home: string
  let input: PassThrough
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-desktop-pipe-"))
    input = new PassThrough()
    Object.defineProperty(process, "stdin", { configurable: true, value: input })
  })
  afterEach(() => {
    Object.defineProperty(process, "stdin", stdin)
    fs.rmSync(home, { recursive: true, force: true })
  })

  async function connect() {
    const errors: string[] = []
    const out = { error: (text: string) => errors.push(text) } as unknown as OutputSink
    input.write(JSON.stringify({ kind: "bind", sessionId: "c", squad: false }) + "\n")
    const pipe = await openDesktopPipe(home, "plugin", out)
    fs.mkdirSync(pipe.directory, { recursive: true })
    const received: unknown[] = []
    const port = await pipe.connect({ sessionId: "private" })
    const disconnected = jest.fn(() => detach())
    const detach = port.listen((value) => received.push(value), disconnected)
    return { pipe, detach, disconnected, errors, received }
  }

  it("ends with 0 when the desktop closes it", async () => {
    const { pipe, disconnected, errors, received } = await connect()
    input.write(frame("hello"))
    input.end()
    await expect(pipe.done).resolves.toBe(0)
    expect(received).toEqual([expect.objectContaining({ sessionId: "private", text: "hello" })])
    expect(disconnected).toHaveBeenCalledTimes(1)
    expect(errors).toEqual([])
  })

  it.each([
    ["broken", '{"kind":\n'],
    ["oversized", frame("x".repeat(400_001))],
    ["misaddressed", JSON.stringify({ kind: "turn", sessionId: "other" }) + "\n"],
  ])("ends with 1 on a %s frame and reads no further", async (_name, bad) => {
    const { pipe, disconnected, errors, received } = await connect()
    input.write(bad)
    input.write(frame("after"))
    await expect(pipe.done).resolves.toBe(1)
    expect(received).toEqual([])
    expect(disconnected).toHaveBeenCalledTimes(1)
    expect(errors).toEqual(["Rejected invalid desktop frame"])
  })

  it("ends with 0 when this side detaches", async () => {
    const { pipe, detach, disconnected } = await connect()
    detach()
    await expect(pipe.done).resolves.toBe(0)
    expect(disconnected).not.toHaveBeenCalled()
  })
})
