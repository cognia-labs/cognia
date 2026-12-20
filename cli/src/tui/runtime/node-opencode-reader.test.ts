import { promises as fsp } from "node:fs"
import os from "node:os"
import path from "node:path"

import { buildSessions, candidateDbPaths, nodeOpencodeReader } from "./node-opencode-reader"

// node:sqlite is a built-in on Node 22.5+; skip the seeded tests when absent.
let sqlite: { DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void } } | null =
  null
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  sqlite = require("node:sqlite")
} catch {
  sqlite = null
}
const maybe = sqlite ? describe : describe.skip

describe("candidateDbPaths", () => {
  it("prefers XDG, then platform defaults", () => {
    const paths = candidateDbPaths("/home/u", {
      XDG_DATA_HOME: "/xdg",
    } as unknown as NodeJS.ProcessEnv)
    expect(paths[0]).toContain("xdg")
    expect(paths.some((p) => p.includes(".local"))).toBe(true)
    expect(paths.some((p) => p.includes("AppData"))).toBe(true)
  })

  it("omits the XDG entry when unset", () => {
    const paths = candidateDbPaths("/home/u", {} as NodeJS.ProcessEnv)
    expect(paths.some((p) => p.includes("xdg"))).toBe(false)
  })

  it("keeps the known store ahead of the macOS platform fallback", () => {
    const paths = candidateDbPaths("/Users/u", {} as NodeJS.ProcessEnv, "darwin")
    expect(paths[0]).toContain(path.join(".local", "share", "opencode"))
    expect(paths[1]).toContain(path.join("Library", "Application Support", "opencode"))
  })

  it("honors a redirected Windows APPDATA directory", () => {
    const paths = candidateDbPaths(
      "C:\\Users\\u",
      { APPDATA: "D:\\Profiles\\u\\Roaming" } as unknown as NodeJS.ProcessEnv,
      "win32"
    )
    expect(paths).toContain(path.join("D:\\Profiles\\u\\Roaming", "opencode", "opencode.db"))
  })
})

describe("nodeOpencodeReader", () => {
  it("returns [] when no db exists", async () => {
    expect(await nodeOpencodeReader("/no-such-home-xyz-123")).toEqual([])
  })
})

maybe("buildSessions (node:sqlite)", () => {
  function seed() {
    const db = new sqlite!.DatabaseSync(":memory:")
    db.exec(`
      CREATE TABLE session (id TEXT, title TEXT, data TEXT);
      CREATE TABLE message (id TEXT, session_id TEXT, role TEXT, data TEXT);
      CREATE TABLE part (id TEXT, message_id TEXT, type TEXT, data TEXT);
      CREATE TABLE job (id TEXT, session_id TEXT, status TEXT, data TEXT);
      INSERT INTO session VALUES ('s1','Fix bug','{"directory":"/repo","time":{"created":10,"updated":20}}');
      INSERT INTO session VALUES ('s2','Child','{"parentID":"s1","time":{"created":12}}');
      -- Assistant inserted first to prove the createdAt sort reorders messages.
      INSERT INTO message VALUES ('m2','s1','assistant','{"time":{"created":15},"modelID":"claude","cost":0.02,"tokens":{"input":100,"output":50,"reasoning":30,"cache":{"read":200,"write":10}}}');
      INSERT INTO message VALUES ('m1','s1','user','{"time":{"created":10}}');
      -- Parts inserted out of id order to prove the id sort reorders them.
      INSERT INTO part VALUES ('p2','m2','text','{"type":"text","text":"done"}');
      INSERT INTO part VALUES ('p1','m2','text','{"type":"text","text":"first"}');
      INSERT INTO part VALUES ('p0','m1','text','{"type":"text","text":"hello"}');
      INSERT INTO job VALUES ('j1','s1','running','{"description":"index","blockedBy":["j0"]}');
    `)
    return db
  }

  it("groups sessions/messages/parts and projects usage (incl. reasoning)", () => {
    const db = seed()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sessions = buildSessions(db as any)
    db.close()
    expect(sessions).toHaveLength(2)
    const s = sessions.find((x) => x.id === "s1")!
    expect(s.cwd).toBe("/repo")
    expect(s.createdAt).toBe(10)
    expect(s.updatedAt).toBe(20)
    expect(s.parentId).toBeUndefined()
    // Messages sorted by createdAt (user turn first despite insert order).
    expect(s.messages.map((m) => m.role)).toEqual(["user", "assistant"])
    const asst = s.messages[1]
    expect(asst?.model).toBe("claude")
    expect(asst?.cost).toBe(0.02)
    expect(asst?.tokens).toMatchObject({
      input: 100,
      output: 50,
      reasoning: 30,
      cacheRead: 200,
      cacheWrite: 10,
    })
    // Parts sorted by id (p1 before p2 despite insert order).
    expect(asst.parts.map((p) => p.text)).toEqual(["first", "done"])
    const user = s.messages[0]
    expect(user?.parts[0]).toMatchObject({ type: "text", text: "hello" })
    // Child sessions expose their parent id for nesting.
    expect(sessions.find((x) => x.id === "s2")?.parentId).toBe("s1")
    expect(s.jobs?.[0]).toMatchObject({
      id: "j1",
      status: "running",
      description: "index",
      dependencies: ["j0"],
    })
  })

  it("returns [] when the expected tables are missing", () => {
    const db = new sqlite!.DatabaseSync(":memory:")
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(buildSessions(db as any)).toEqual([])
    db.close()
  })

  it("reads flat columns and tolerates non-JSON data blobs", () => {
    const db = new sqlite!.DatabaseSync(":memory:")
    db.exec(`
      CREATE TABLE session (id TEXT, title TEXT, directory TEXT, created INTEGER, updated INTEGER, data TEXT);
      CREATE TABLE message (id TEXT, sessionID TEXT, role TEXT, created INTEGER);
      CREATE TABLE part (id TEXT, messageID TEXT, type TEXT, text TEXT);
      INSERT INTO session VALUES ('s2','Flat','/flat',5,9,'not-json');
      INSERT INTO message VALUES ('m1','s2','user',5);
      INSERT INTO part VALUES ('p1','m1','text','hi');
    `)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sessions = buildSessions(db as any)
    db.close()
    expect(sessions[0].cwd).toBe("/flat")
    expect(sessions[0].createdAt).toBe(5)
    expect(sessions[0].updatedAt).toBe(9)
    expect(sessions[0].messages[0].parts[0]).toMatchObject({ text: "hi" })
  })

  it("merges legacy part/message tables with OpenCode 2.4 session_part/session_message in ordinal order", () => {
    const db = new sqlite!.DatabaseSync(":memory:")
    db.exec(`
      CREATE TABLE session (id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT, session_id TEXT, role TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT, session_id TEXT, role TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE part (id TEXT, message_id TEXT, type TEXT, text TEXT, time_updated INTEGER);
      CREATE TABLE session_part (id TEXT, message_id TEXT, ordinal INTEGER, type TEXT, text TEXT, time_updated INTEGER);
      INSERT INTO session VALUES ('s1', 'Hybrid', '/repo', 100, 300);
      INSERT INTO message VALUES ('m1', 's1', 'user', 100, 100);
      INSERT INTO message VALUES ('m2', 's1', 'assistant', 200, 200);
      INSERT INTO session_message VALUES ('m2', 's1', 'assistant', 200, 250);
      INSERT INTO session_message VALUES ('m3', 's1', 'assistant', 300, 300);
      INSERT INTO part VALUES ('p1', 'm1', 'text', 'hello', 100);
      INSERT INTO part VALUES ('p2', 'm2', 'text', 'old-reply', 200);
      INSERT INTO session_part VALUES ('p2', 'm2', 0, 'text', 'updated-reply', 250);
      INSERT INTO session_part VALUES ('p_b', 'm3', 1, 'text', 'second-by-ordinal', 300);
      INSERT INTO session_part VALUES ('p_a', 'm3', 0, 'text', 'first-by-ordinal', 300);
    `)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sessions = buildSessions(db as any)
    db.close()
    expect(sessions).toHaveLength(1)
    expect(sessions[0].messages).toHaveLength(3)
    expect(sessions[0].messages[0].parts[0]).toMatchObject({ text: "hello" })
    expect(sessions[0].messages[1].parts).toHaveLength(1)
    expect(sessions[0].messages[1].parts[0]).toMatchObject({ text: "updated-reply" })
    expect(sessions[0].messages[2].parts.map((p) => p.text)).toEqual([
      "first-by-ordinal",
      "second-by-ordinal",
    ])
  })
})

maybe("nodeOpencodeReader (seeded on disk)", () => {
  let home: string
  beforeAll(async () => {
    home = await fsp.mkdtemp(path.join(os.tmpdir(), "cognia-oc-"))
    const dir = path.join(home, ".local", "share", "opencode")
    await fsp.mkdir(dir, { recursive: true })
    const db = new sqlite!.DatabaseSync(path.join(dir, "opencode.db"))
    db.exec(`
      CREATE TABLE session (id TEXT, title TEXT, data TEXT);
      CREATE TABLE message (id TEXT, session_id TEXT, role TEXT, data TEXT);
      CREATE TABLE part (id TEXT, message_id TEXT, type TEXT, data TEXT);
      INSERT INTO session VALUES ('s1','On disk','{"directory":"/d","time":{"created":1,"updated":2}}');
      INSERT INTO message VALUES ('m1','s1','assistant','{"time":{"created":1},"tokens":{"input":9,"output":3}}');
      INSERT INTO part VALUES ('p1','m1','text','{"type":"text","text":"yo"}');
    `)
    db.close()
  })
  afterAll(async () => {
    await fsp.rm(home, { recursive: true, force: true })
  })

  it("opens the store read-only and returns the sessions", async () => {
    const sessions = await nodeOpencodeReader(home)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].title).toBe("On disk")
    expect(sessions[0].messages[0].tokens).toMatchObject({ input: 9, output: 3 })
  })

  it("reads OpenCode v2.6 session_v2 even when codemode_repl_session precedes it and honors OPENCODE_DB", () => {
    expect(candidateDbPaths("/home/u", { OPENCODE_DB: "/tmp/custom.db" })[0]).toBe("/tmp/custom.db")
    expect(
      candidateDbPaths("/home/u", {
        OPENCODE_DB: "alt.db",
        XDG_DATA_HOME: "/xdg",
      })[0]
    ).toBe(path.join("/xdg", "opencode", "alt.db"))
    expect(
      candidateDbPaths("/home/u", { OPENCODE_DB: ":memory:" }).some((p) => p.includes(":memory:"))
    ).toBe(false)

    const db = new sqlite!.DatabaseSync(":memory:")
    db.exec(`
      CREATE TABLE codemode_repl_session (session_id TEXT PRIMARY KEY);
      CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT);
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
      CREATE TABLE session_part (id TEXT PRIMARY KEY, message_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
      INSERT INTO codemode_repl_session VALUES ('s_v2');
      INSERT INTO session_v2 VALUES ('s_v2', '/repo', 'V2', '{"providerID":"anthropic","id":"claude-sonnet-5-5"}', 10, 20);
      INSERT INTO session_message VALUES ('m1', 's_v2', 'user', 10, 10, '{"text":"Hi"}');
      INSERT INTO session_message VALUES ('m2', 's_v2', 'assistant', 15, 20, '{"model":{"providerID":"anthropic","id":"claude-sonnet-5-5"}}');
      INSERT INTO session_part VALUES ('p1', 'm2', 0, 'text', '{"type":"text","text":"Hello"}');
    `)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sessions = buildSessions(db as any)
    db.close()
    expect(sessions).toHaveLength(1)
    expect(sessions[0].id).toBe("s_v2")
    expect(sessions[0].model).toBe("anthropic/claude-sonnet-5-5")
    expect(sessions[0].messages).toHaveLength(2)
    expect(sessions[0].messages[0]).toMatchObject({
      role: "user",
      parts: [{ type: "text", text: "Hi" }],
    })
    expect(sessions[0].messages[1]).toMatchObject({
      role: "assistant",
      model: "anthropic/claude-sonnet-5-5",
    })
  })
})
