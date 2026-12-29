import test from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { pathToFileURL } from "node:url"

import {
  COMPILED_WORKER_ENTRY,
  stagedResourceDir,
  standaloneResourceDir,
  indexWorkerEntry,
} from "./resources.ts"

const bundle = pathToFileURL(path.resolve("/opt/cognia/sidecar/agent-host-core.mjs")).href

test("a compiled executable keeps its data files beside itself and embeds the thread", () => {
  const execPath = path.join("/opt", "cognia", "cognia-agent")
  const standalone = standaloneResourceDir({ bunStandalone: true, execPath })
  assert.equal(standalone, path.dirname(execPath))
  assert.equal(indexWorkerEntry(bundle, { standalone, staged: null }), COMPILED_WORKER_ENTRY)
  assert.equal(standaloneResourceDir({ bunStandalone: false, execPath }), null)
})

test("a bundle starts the thread from the directory its build named, never from itself", () => {
  const staged = stagedResourceDir("./code-index/", bundle)!
  assert.equal(path.normalize(`${staged}/`), path.normalize("/opt/cognia/sidecar/code-index/"))
  const entry = indexWorkerEntry(bundle, { standalone: null, staged })
  assert.equal(entry, path.join(staged, "worker.mjs"))
})

test("from source the thread is its own module", () => {
  assert.equal(stagedResourceDir(undefined, bundle), null)
  const entry = indexWorkerEntry(bundle, { standalone: null, staged: null })
  assert.ok(entry instanceof URL)
  assert.equal(entry.href, bundle)
})
