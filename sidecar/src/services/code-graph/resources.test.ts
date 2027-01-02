import test from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { pathToFileURL } from "node:url"

import {
  COMPILED_WORKER_ENTRY,
  hostResources,
  stagedResourceDir,
  standaloneResourceDir,
} from "./resources.ts"

const bundle = pathToFileURL(path.resolve("/opt/cognia/sidecar/agent-host-core.mjs")).href

test("a compiled executable keeps its data files beside itself and embeds the thread", () => {
  const execPath = path.join("/opt", "cognia", "cognia-agent")
  const standalone = standaloneResourceDir({ bunStandalone: true, execPath })
  assert.deepEqual(hostResources({ standalone, staged: null }), {
    worker: COMPILED_WORKER_ENTRY,
    grammars: path.join("/opt", "cognia", "grammars"),
    treeSitter: path.join("/opt", "cognia", "tree-sitter.wasm"),
  })
  assert.equal(standaloneResourceDir({ bunStandalone: false, execPath }), null)
})

test("a bundle names the directory its build staged, never itself", () => {
  const staged = stagedResourceDir("./code-index/", bundle)!
  assert.equal(path.normalize(`${staged}/`), path.normalize("/opt/cognia/sidecar/code-index/"))
  assert.deepEqual(hostResources({ standalone: null, staged }), {
    worker: path.join(staged, "worker.mjs"),
    grammars: path.join(staged, "grammars"),
  })
})

test("from source the index finds its files itself", () => {
  assert.equal(stagedResourceDir(undefined, bundle), null)
  assert.deepEqual(hostResources(), {})
})
