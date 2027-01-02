// Whether the code index works in this very build: its thread, its grammars and the
// parser's runtime are files a build can leave out, which a host only notices when
// somebody searches.

import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { openIndex } from "@cognia/code-index"

import { hostResources } from "./resources.ts"

/** Index a file and find it again. Null when that works, else what does not. */
export async function probeCodeIndex(): Promise<string | null> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "code-index-probe-"))
  const index = openIndex({ root, database: ":memory:", resources: hostResources() })
  try {
    await fsp.writeFile(path.join(root, "probe.ts"), "export const answer = (): number => 42\n")
    const { hits, coverage } = await index.search("answer")
    if (hits.length !== 1) return coverage.failure ?? "the file is not found again"
    return (await index.status()).sharesThread ?? null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  } finally {
    await index.close()
    await fsp.rm(root, { recursive: true, force: true })
  }
}
