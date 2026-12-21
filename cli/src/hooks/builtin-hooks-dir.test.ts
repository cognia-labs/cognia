/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { builtinHookScripts } from "../../../lib/ai/agent/execution/hooks/builtin-hooks"
import {
  BUILTIN_HOOK_FLAG,
  builtinHookLauncher,
  builtinHooksDirCandidates,
  resolveBuiltinHooksDir,
  runBuiltinHookScript,
} from "./builtin-hooks-dir"

const repoRoot = path.resolve(__dirname, "..", "..", "..")

function stubInstall(root: string, skip: string[] = []): string {
  const dir = path.join(root, "hooks", "builtin")
  fs.mkdirSync(dir, { recursive: true })
  for (const script of builtinHookScripts()) {
    if (!skip.includes(script)) fs.writeFileSync(path.join(dir, script), "")
  }
  return dir
}

describe("builtinHooksDirCandidates", () => {
  it("resolves the repo root from the source checkout, not the cwd", () => {
    const candidates = builtinHooksDirCandidates({ packaged: false, moduleDir: __dirname })
    expect(candidates).toEqual([path.join(repoRoot, "hooks", "builtin")])
  })

  it("puts a standalone binary's own directory first", () => {
    const candidates = builtinHooksDirCandidates({
      packaged: true,
      execPath: "/opt/cognia/cognia-agent",
      moduleDir: "/$bunfs/root",
    })
    expect(candidates[0]).toBe(path.join("/opt/cognia", "hooks", "builtin"))
  })

  it("uses a bundle's own directory for the Node layouts", () => {
    expect(builtinHooksDirCandidates({ packaged: false, moduleDir: "/app/brain" })).toEqual([
      path.join("/app/brain", "hooks", "builtin"),
    ])
  })

  it("resolves the install root from a code-split chunks/ directory in Node layouts", () => {
    expect(builtinHooksDirCandidates({ packaged: false, moduleDir: "/app/brain/chunks" })).toEqual([
      path.join("/app/brain", "hooks", "builtin"),
      path.join("/app/brain", "chunks", "hooks", "builtin"),
    ])
  })

  it("normalizes and deduplicates relative packaged execPath and chunks/ moduleDir", () => {
    expect(
      builtinHooksDirCandidates({
        packaged: true,
        execPath: path.join("dist", "cognia-agent"),
        moduleDir: path.join("dist", "chunks"),
      })
    ).toEqual([
      path.resolve("dist", "hooks", "builtin"),
      path.resolve("dist", "chunks", "hooks", "builtin"),
    ])
  })
})

describe("resolveBuiltinHooksDir", () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "builtin-hooks-dir-"))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it("finds the checkout's scripts", () => {
    const { dir } = resolveBuiltinHooksDir({ packaged: false, moduleDir: __dirname })
    expect(dir).toBe(path.join(repoRoot, "hooks", "builtin"))
  })

  // F12: a project that ships its own hooks/builtin must not stand in for the
  // product's scripts, whatever directory the CLI starts in.
  it("ignores a hooks/builtin planted in the working directory", () => {
    const project = path.join(tmp, "project")
    stubInstall(project)
    const cwd = process.cwd()
    process.chdir(project)
    try {
      const resolved = resolveBuiltinHooksDir({
        packaged: true,
        execPath: path.join(tmp, "install", "cognia-agent"),
        moduleDir: path.join(tmp, "install"),
      })
      expect(resolved.dir).toBeNull()
      expect(resolved.expected).toBe(path.join(tmp, "install", "hooks", "builtin"))
    } finally {
      process.chdir(cwd)
    }
  })

  it("skips an install that lacks a script", () => {
    const install = path.join(tmp, "install")
    stubInstall(install, ["command-auth-gate.mjs"])
    const resolved = resolveBuiltinHooksDir({ packaged: false, moduleDir: install })
    expect(resolved).toEqual({ dir: null, expected: path.join(install, "hooks", "builtin") })
  })

  it("finds scripts at the install root when invoked from a code-split chunks/ module", () => {
    const install = path.join(tmp, "brain")
    const dir = stubInstall(install)
    const chunksDir = path.join(install, "chunks")
    fs.mkdirSync(chunksDir, { recursive: true })
    expect(resolveBuiltinHooksDir({ packaged: false, moduleDir: chunksDir })).toEqual({
      dir,
      expected: dir,
    })
  })
})

describe("builtinHookLauncher", () => {
  it("re-executes a standalone binary in built-in hook mode", () => {
    expect(builtinHookLauncher({ packaged: true, execPath: "/opt/cognia/cognia-agent" })).toEqual([
      "/opt/cognia/cognia-agent",
      BUILTIN_HOOK_FLAG,
    ])
  })

  it("runs a Node process's scripts with its own node", () => {
    expect(builtinHookLauncher({ packaged: false, execPath: "/usr/bin/node" })).toEqual([
      "/usr/bin/node",
    ])
  })
})

describe("runBuiltinHookScript", () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "builtin-hook-run-"))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  class Refused extends Error {}
  const fail = (message: string): never => {
    throw new Refused(message)
  }

  it("imports a registry script from the install", async () => {
    const dir = stubInstall(tmp)
    const importModule = jest.fn(async () => undefined)
    const script = path.join(dir, "pii-safety-guard.mjs")
    await runBuiltinHookScript(script, { packaged: false, moduleDir: tmp, importModule, fail })
    expect(importModule).toHaveBeenCalledWith(pathToFileURL(script).href)
  })

  it("refuses a script outside the install", async () => {
    stubInstall(tmp)
    const elsewhere = stubInstall(path.join(tmp, "project"))
    const importModule = jest.fn(async () => undefined)
    await expect(
      runBuiltinHookScript(path.join(elsewhere, "pii-safety-guard.mjs"), {
        packaged: false,
        moduleDir: tmp,
        importModule,
        fail,
      })
    ).rejects.toThrow(/not a built-in hook script/)
    expect(importModule).not.toHaveBeenCalled()
  })

  it("refuses a file that is not a registry script", async () => {
    const dir = stubInstall(tmp)
    fs.writeFileSync(path.join(dir, "extra.mjs"), "")
    await expect(
      runBuiltinHookScript(path.join(dir, "extra.mjs"), {
        packaged: false,
        moduleDir: tmp,
        importModule: async () => undefined,
        fail,
      })
    ).rejects.toThrow(/not a built-in hook script/)
  })

  it("reports a missing install instead of running anything", async () => {
    await expect(
      runBuiltinHookScript(path.join(tmp, "hooks", "builtin", "pii-safety-guard.mjs"), {
        packaged: false,
        moduleDir: tmp,
        importModule: async () => undefined,
        fail,
      })
    ).rejects.toThrow(/not installed/)
  })

  it("needs a script path", async () => {
    stubInstall(tmp)
    await expect(
      runBuiltinHookScript(undefined, { packaged: false, moduleDir: tmp, fail })
    ).rejects.toThrow(/needs a script path/)
  })
})
