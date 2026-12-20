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

  it("clears session name on empty session_info and recovers past leading corrupt lines", () => {
    const agentDir = scratch()
    const cwd = path.join(agentDir, "work")
    const dir = path.join(agentDir, "sessions", piSessionDirName(cwd))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, "cleared.jsonl"),
      [
        "{corrupt-first-line",
        JSON.stringify({ type: "session", version: 3, id: "id-clear", cwd }),
        JSON.stringify({ type: "session_info", id: "s1", parentId: null, name: "Before" }),
        JSON.stringify({ type: "session_info", id: "s2", parentId: "s1", name: "   " }),
      ].join("\n") + "\n"
    )
    const [record] = listPiSessions({ cwd, agentDir })
    expect(record).toMatchObject({ id: "id-clear" })
    expect(record.name).toBeUndefined()
  })

  it("resolves sessionDir from project .pi/settings.json and global settings.json", () => {
    const root = scratch()
    const agentDir = path.join(root, "agent")
    const globalStore = path.join(root, "global-sessions")
    const cwd = path.join(root, "repo")
    const relProjectStore = path.join(cwd, "rel-sessions")
    fs.mkdirSync(agentDir, { recursive: true })
    fs.mkdirSync(globalStore, { recursive: true })
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true })
    fs.mkdirSync(relProjectStore, { recursive: true })

    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ sessionDir: globalStore })
    )
    fs.writeFileSync(
      path.join(globalStore, "g.jsonl"),
      JSON.stringify({ type: "session", version: 3, id: "global-id", cwd }) + "\n"
    )
    expect(listPiSessions({ cwd, agentDir, env: {} }).map((r) => r.id)).toEqual(["global-id"])

    // Project `.pi/settings.json` relative `sessionDir` takes precedence over global settings.
    fs.writeFileSync(
      path.join(cwd, ".pi", "settings.json"),
      JSON.stringify({ sessionDir: "rel-sessions" })
    )
    fs.writeFileSync(
      path.join(relProjectStore, "p.jsonl"),
      JSON.stringify({ type: "session", version: 3, id: "project-id", cwd }) + "\n"
    )
    expect(listPiSessions({ cwd, agentDir, env: {} }).map((r) => r.id)).toEqual(["project-id"])
  })

  it("derives updatedAt from the latest user/assistant message timestamp rather than mtime", () => {
    const agentDir = scratch()
    const cwd = path.join(agentDir, "work")
    writeSession(agentDir, cwd, "newer-msg.jsonl", [
      { type: "session", version: 3, id: "s-newer", timestamp: "2026-01-01T00:00:00.000Z", cwd },
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-05-01T12:00:00.000Z",
        message: { role: "assistant", content: "hi" },
      },
    ])
    writeSession(agentDir, cwd, "older-msg.jsonl", [
      { type: "session", version: 3, id: "s-older", timestamp: "2026-01-01T00:00:00.000Z", cwd },
      {
        type: "message",
        id: "m2",
        parentId: null,
        timestamp: "2026-01-02T00:00:00.000Z",
        message: { role: "user", content: "old" },
      },
    ])
    const records = listPiSessions({ cwd, agentDir })
    expect(records.map((r) => r.id)).toEqual(["s-newer", "s-older"])
    expect(records[0]!.updatedAt).toBe("2026-05-01T12:00:00.000Z")
  })

  it("compares timestamps chronologically across timezones and stops on non-session valid JSON lines", () => {
    const agentDir = scratch()
    const cwd = path.join(agentDir, "work")
    writeSession(agentDir, cwd, "tz-earlier.jsonl", [
      { type: "session", version: 3, id: "s-earlier", timestamp: "2026-01-01T00:00:00.000Z", cwd },
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-05-01T10:00:00+08:00",
        message: { role: "user", content: "02:00Z" },
      },
    ])
    writeSession(agentDir, cwd, "tz-later.jsonl", [
      { type: "session", version: 3, id: "s-later", timestamp: "2026-01-01T00:00:00.000Z", cwd },
      {
        type: "message",
        id: "m2",
        parentId: null,
        timestamp: "2026-05-01T05:00:00.000Z",
        message: { role: "user", content: "05:00Z" },
      },
    ])
    writeSession(agentDir, cwd, "non-session.jsonl", [
      { type: "event", payload: "not a session header" },
      { type: "session", version: 3, id: "s-embedded", cwd },
    ])
    expect(listPiSessions({ cwd, agentDir }).map((r) => r.id)).toEqual(["s-later", "s-earlier"])
  })
})
