import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { listPiSessions, piAgentDir, piSessionDirName, piSessionsRoot } from "./pi-sessions"

function scratch(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-sessions-"))
}

function writeSession(
  agentDir: string,
  cwd: string,
  file: string,
  lines: Array<Record<string, unknown>>
): string {
  const dir = path.join(agentDir, "sessions", piSessionDirName(cwd))
  fs.mkdirSync(dir, { recursive: true })
  const target = path.join(dir, file)
  fs.writeFileSync(target, lines.map((line) => JSON.stringify(line)).join("\n") + "\n")
  return target
}

describe("piSessionDirName", () => {
  it("encodes the way Pi's session-manager does", () => {
    expect(piSessionDirName("/Users/me/Project/app")).toBe("--Users-me-Project-app--")
  })
})

describe("piAgentDir", () => {
  it("honours PI_CODING_AGENT_DIR and defaults to ~/.pi/agent", () => {
    expect(piAgentDir({ PI_CODING_AGENT_DIR: "/custom" })).toBe("/custom")
    expect(piAgentDir({})).toBe(path.join(os.homedir(), ".pi", "agent"))
  })
})

describe("piSessionsRoot", () => {
  it("honours PI_CODING_AGENT_SESSION_DIR independently of the agent dir", () => {
    expect(piSessionsRoot({ PI_CODING_AGENT_SESSION_DIR: " /elsewhere " }, "/agent")).toBe(
      "/elsewhere"
    )
    expect(piSessionsRoot({ PI_CODING_AGENT_DIR: "/custom" })).toBe(
      path.join("/custom", "sessions")
    )
    expect(piSessionsRoot({ PI_CODING_AGENT_SESSION_DIR: "  " }, "/agent")).toBe(
      path.join("/agent", "sessions")
    )
  })
})

describe("listPiSessions", () => {
  it("lists a store relocated by PI_CODING_AGENT_SESSION_DIR, not the agent dir's", () => {
    const agentDir = scratch()
    const relocated = scratch()
    const cwd = path.join(agentDir, "work")
    writeSession(agentDir, cwd, "stale.jsonl", [{ type: "session", id: "id-stale", cwd }])
    const dir = path.join(relocated, piSessionDirName(cwd))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, "live.jsonl"),
      JSON.stringify({ type: "session", id: "id-live", cwd }) + "\n"
    )
    const env = { PI_CODING_AGENT_SESSION_DIR: relocated }
    expect(listPiSessions({ cwd, agentDir, env }).map((r) => r.id)).toEqual(["id-live"])
    expect(listPiSessions({ cwd, agentDir, env: {} }).map((r) => r.id)).toEqual(["id-stale"])
  })

  it("reads the header id, cwd, created time and the last session_info name", () => {
    const agentDir = scratch()
    const cwd = path.join(agentDir, "work")
    writeSession(agentDir, cwd, "a.jsonl", [
      { type: "session", version: 3, id: "id-a", timestamp: "2026-01-01T00:00:00.000Z", cwd },
      { type: "session_info", id: "x", parentId: null, name: "first name" },
      { type: "message", id: "y", parentId: "x", message: { role: "user", content: "hi" } },
      { type: "session_info", id: "z", parentId: "y", name: "final name" },
    ])
    const [record] = listPiSessions({ cwd, agentDir })
    expect(record).toMatchObject({
      id: "id-a",
      cwd,
      name: "final name",
      createdAt: "2026-01-01T00:00:00.000Z",
    })
    expect(typeof record.updatedAt).toBe("string")
  })

  it("filters to the working directory and skips files without a session header", () => {
    const agentDir = scratch()
    const cwd = path.join(agentDir, "work")
    const other = path.join(agentDir, "other")
    writeSession(agentDir, cwd, "a.jsonl", [{ type: "session", id: "id-a", cwd }])
    writeSession(agentDir, cwd, "moved.jsonl", [{ type: "session", id: "id-m", cwd: other }])
    writeSession(agentDir, cwd, "junk.jsonl", [{ type: "message", id: "n" }])
    writeSession(agentDir, cwd, "notes.txt", [{ type: "session", id: "id-t", cwd }])
    writeSession(agentDir, other, "b.jsonl", [{ type: "session", id: "id-b", cwd: other }])

    expect(listPiSessions({ cwd, agentDir }).map((r) => r.id)).toEqual(["id-a"])
    // No cwd: every directory, junk still excluded.
    expect(
      listPiSessions({ agentDir })
        .map((r) => r.id)
        .sort()
    ).toEqual(["id-a", "id-b", "id-m"])
  })

  it("is empty, not an error, when the store does not exist", () => {
    expect(listPiSessions({ cwd: "/nowhere", agentDir: path.join(scratch(), "absent") })).toEqual(
      []
    )
  })

  it("reads headers larger than 64 KiB and matches symlinked working directories (A11)", () => {
    const root = scratch()
    const realWork = path.join(root, "real-work")
    const linkWork = path.join(root, "link-work")
    fs.mkdirSync(realWork, { recursive: true })
    fs.symlinkSync(realWork, linkWork)

    const longField = "x".repeat(70 * 1024)
    writeSession(root, realWork, "big-header.jsonl", [
      { type: "session", version: 3, id: "id-big", cwd: realWork, padding: longField },
    ])
    expect(listPiSessions({ cwd: linkWork, agentDir: root }).map((r) => r.id)).toEqual(["id-big"])
  })

  it("lists flat .jsonl sessions written directly inside custom sessionDir / PI_CODING_AGENT_SESSION_DIR", () => {
    const customDir = scratch()
    const cwdA = path.join(customDir, "work-a")
    const cwdB = path.join(customDir, "work-b")
    fs.writeFileSync(
      path.join(customDir, "2026-01-01_flat-a.jsonl"),
      JSON.stringify({ type: "session", version: 3, id: "flat-a", cwd: cwdA }) + "\n"
    )
    fs.writeFileSync(
      path.join(customDir, "2026-01-01_flat-b.jsonl"),
      JSON.stringify({ type: "session", version: 3, id: "flat-b", cwd: cwdB }) + "\n"
    )

    expect(listPiSessions({ cwd: cwdA, sessionDir: customDir }).map((r) => r.id)).toEqual([
      "flat-a",
    ])
    expect(
      listPiSessions({ sessionDir: customDir })
        .map((r) => r.id)
        .sort()
    ).toEqual(["flat-a", "flat-b"])
    expect(
      listPiSessions({ cwd: cwdB, env: { PI_CODING_AGENT_SESSION_DIR: customDir } }).map(
        (r) => r.id
      )
    ).toEqual(["flat-b"])

    const explicitAgent = scratch()
    const explicitSessionDir = path.join(explicitAgent, "sessions", "--work-a--")
    fs.mkdirSync(explicitSessionDir, { recursive: true })
    fs.writeFileSync(
      path.join(explicitSessionDir, "2026-01-01_agent-scoped.jsonl"),
      JSON.stringify({ type: "session", version: 3, id: "agent-scoped", cwd: cwdA }) + "\n"
    )
    const prev = process.env.PI_CODING_AGENT_SESSION_DIR
    process.env.PI_CODING_AGENT_SESSION_DIR = customDir
    try {
      expect(listPiSessions({ agentDir: explicitAgent }).map((r) => r.id)).toEqual(["agent-scoped"])
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
      else process.env.PI_CODING_AGENT_SESSION_DIR = prev
    }
  })
})
