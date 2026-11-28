import { test } from "node:test"
import assert from "node:assert/strict"

import builtinData from "../../../lib/settings/builtin-tools-data.json" with { type: "json" }

import {
  WORKSPACE_TRUST_CHECK_METHOD,
  createWorkspaceTrustGate,
  isRestrictedTool,
  turnFolders,
} from "./workspace-trust.ts"

type Call = { method: string; params: unknown; options?: { timeoutMs?: number } }

function host(answer: (params: { roots: string[] }) => unknown) {
  const calls: Call[] = []
  return {
    calls,
    rpc: {
      async call(method: string, params: unknown, options?: { timeoutMs?: number }) {
        calls.push({ method, params, options })
        const result = answer(params as { roots: string[] })
        if (result instanceof Error) throw result
        return result
      },
    },
  }
}

const trusted = (params: { roots: string[] }) => ({
  restricted: false,
  folders: params.roots.map((path) => ({ path, restricted: false })),
})

test("every approval-gated built-in is restricted in both spellings, read-only ones are not", () => {
  for (const category of builtinData.categories) {
    for (const tool of category.tools) {
      for (const name of [tool.name, `mcp__${builtinData.serverName}__${tool.name}`]) {
        assert.equal(isRestrictedTool(name), tool.requiresApproval, name)
      }
    }
  }
})

test("SDK native mutators and plugin tools are restricted; other servers' tools are not", () => {
  for (const name of ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit"]) {
    assert.equal(isRestrictedTool(name), true, name)
  }
  for (const name of ["Read", "Glob", "Grep", "WebFetch", "TodoWrite", "Task"]) {
    assert.equal(isRestrictedTool(name), false, name)
  }
  assert.equal(isRestrictedTool("mcp__cognia-plugin-tools__computer_use"), true)
  // A same-named tool on another MCP server is not the built-in.
  assert.equal(isRestrictedTool("mcp__other__write"), false)
})

test("a turn's folders are its cwd then its extra directories, once each", () => {
  assert.deepEqual(
    turnFolders({ cwd: "/repo", additionalDirectories: ["/lib", "/repo", " ", 7, "/lib"] }),
    ["/repo", "/lib"]
  )
  assert.deepEqual(turnFolders({}), [])
  assert.deepEqual(turnFolders(null), [])
})

test("without a Host channel there is no gate", () => {
  assert.equal(createWorkspaceTrustGate({ hostRpc: null, sendOptions: { cwd: "/repo" } }), null)
})

test("a read-only tool, or a turn without a folder, never asks the Host", async () => {
  const h = host(trusted)
  const gate = createWorkspaceTrustGate({ hostRpc: h.rpc, sendOptions: { cwd: "/repo" } })!
  assert.equal(await gate.denial("Read"), null)
  const folderless = createWorkspaceTrustGate({ hostRpc: h.rpc, sendOptions: {} })!
  assert.equal(await folderless.denial("Bash"), null)
  assert.equal(h.calls.length, 0)
})

test("a trusted folder lets a mutating tool run; the Host is asked about every folder", async () => {
  const h = host(trusted)
  const gate = createWorkspaceTrustGate({
    hostRpc: h.rpc,
    sendOptions: { cwd: "/repo", additionalDirectories: ["/shared"] },
  })!
  assert.equal(await gate.denial("Bash"), null)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0]!.method, WORKSPACE_TRUST_CHECK_METHOD)
  assert.deepEqual(h.calls[0]!.params, { roots: ["/repo", "/shared"] })
  assert.ok((h.calls[0]!.options?.timeoutMs ?? 0) > 0)
})

test("an untrusted folder denies, naming the folder", async () => {
  const h = host((params) => ({
    restricted: true,
    folders: params.roots.map((path) => ({ path, restricted: path === "/shared" })),
  }))
  const gate = createWorkspaceTrustGate({
    hostRpc: h.rpc,
    sendOptions: { cwd: "/repo", additionalDirectories: ["/shared"] },
  })!
  const denial = await gate.denial("mcp__cognia-tools__write")
  assert.match(denial ?? "", /Restricted Mode/)
  assert.match(denial ?? "", /"\/shared" is not a trusted folder/)
  assert.equal(await gate.projectContentAllowed(), false)
})

test("a revocation reaches the next call: the Host is asked every time", async () => {
  let trust = true
  const h = host((params) => ({
    restricted: !trust,
    folders: params.roots.map((path) => ({ path, restricted: !trust })),
  }))
  const sendOptions = { cwd: "/repo" }
  const gate = createWorkspaceTrustGate({ hostRpc: h.rpc, sendOptions })!
  assert.equal(await gate.denial("Bash"), null)
  trust = false
  assert.notEqual(await gate.denial("Bash"), null)
  // The cwd is read live too: a turn moved to another folder is asked about it.
  sendOptions.cwd = "/elsewhere"
  await gate.denial("Bash")
  assert.deepEqual(h.calls.at(-1)!.params, { roots: ["/elsewhere"] })
})

test("a Host that fails, times out or answers badly restricts", async () => {
  const failing = host(() => new Error("host_rpc workspaceTrust.check timed out after 10000 ms"))
  const gate = createWorkspaceTrustGate({ hostRpc: failing.rpc, sendOptions: { cwd: "/repo" } })!
  assert.match((await gate.denial("Bash")) ?? "", /could not be checked \(host_rpc/)
  assert.equal(await gate.projectContentAllowed(), false)

  for (const answer of [
    null,
    {},
    { restricted: "no", folders: [{ path: "/repo", restricted: false }] },
    // An answer that leaves a folder out says nothing about it.
    { restricted: false, folders: [] },
    { restricted: false, folders: [{ path: "/other", restricted: false }] },
    // A folder without an explicit `false` is restricted.
    { restricted: false, folders: [{ path: "/repo" }] },
  ]) {
    const odd = host(() => answer)
    const oddGate = createWorkspaceTrustGate({ hostRpc: odd.rpc, sendOptions: { cwd: "/repo" } })!
    assert.notEqual(await oddGate.denial("Bash"), null, JSON.stringify(answer))
  }
})
