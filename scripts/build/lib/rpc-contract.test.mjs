import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { rpcContractDigest } from "./rpc-contract.mjs"

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..")
const PROTOCOL = "rpc/protocol.ts"
const HANDOFF = "handoff-envelope.ts"
const WORKER = "worker-manifest.ts"

/** The digest of this checkout's protocol after `edits` to its real sources. */
async function digestAfter(t, edits = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rpc-contract-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const agent = path.join(root, "packages/agent")
  fs.cpSync(path.join(REPO_ROOT, "packages/agent/src"), path.join(agent, "src"), {
    recursive: true,
  })
  fs.symlinkSync(
    path.join(REPO_ROOT, "packages/agent/node_modules"),
    path.join(agent, "node_modules"),
    "junction"
  )
  for (const [file, from, to] of edits) {
    const target = path.join(agent, "src", file)
    const source = fs.readFileSync(target, "utf8")
    assert.ok(source.includes(from), `${file} no longer contains ${from}`)
    fs.writeFileSync(target, source.replace(from, to))
  }
  return rpcContractDigest(root)
}

test("text for readers and the order of the source are not part of the contract", async (t) => {
  const original = await digestAfter(t)
  assert.match(original, /^[a-f0-9]{64}$/)
  assert.equal(original, await rpcContractDigest(REPO_ROOT))
  assert.equal(
    await digestAfter(t, [
      [PROTOCOL, "/** Recorded on the abort receipt", "/** Written to the abort receipt"],
      [PROTOCOL, "handoff must be a valid stable", "the handoff has to be a stable"],
      [PROTOCOL, '["none", "idempotent", "non-idempotent"]', '["idempotent", "none", "non-idempotent"]'],
      [
        PROTOCOL,
        "  initialized: { params: emptyParams, result: okResult },\n  shutdown: { params: emptyParams, result: okResult },",
        "  shutdown: { params: emptyParams, result: okResult },\n  initialized: { params: emptyParams, result: okResult },",
      ],
      [HANDOFF, " * Stable, secret-free handoff contract", " * The handoff contract"],
    ]),
    original
  )
})

for (const [change, edit] of [
  ["the protocol version", [PROTOCOL, "RPC_PROTOCOL_VERSION = 2", "RPC_PROTOCOL_VERSION = 3"]],
  ["an error code", [PROTOCOL, "sessionBusy: -32001", "sessionBusy: -32101"]],
  [
    "a parameter that became required",
    [PROTOCOL, "cwd: v.optional(nonEmptyString)", "cwd: nonEmptyString"],
  ],
  [
    "a result that drops unknown fields",
    [PROTOCOL, "const okResult = v.looseObject(", "const okResult = v.object("],
  ],
  ["a limit", [PROTOCOL, "v.maxValue(10_000)", "v.maxValue(1_000)"]],
  ["a method that may no longer be repeated", [PROTOCOL, '  "initialize",\n  "initialized",\n  "shutdown",\n  "model/refresh"', '  "initialize",\n  "initialized",\n  "model/list",\n  "shutdown",\n  "model/refresh"']],
  ["a notification", [PROTOCOL, '  "tool/progress",', '  "tool/progressed",']],
  [
    "a rule between two parameters",
    [PROTOCOL, "(params.targetTurnCommandId === undefined) ===", "(params.targetTurnCommandId === undefined) !=="],
  ],
  ["the worker's manifest", [WORKER, "taskWorkspace: v.object({ enabled: v.boolean() })", "taskWorkspace: v.object({})"]],
  ["the handoff rule", [HANDOFF, "identity.depth < 1", "identity.depth < 2"]],
]) {
  test(`${change} is part of the contract`, async (t) => {
    assert.notEqual(await digestAfter(t, [edit]), await rpcContractDigest(REPO_ROOT))
  })
}
