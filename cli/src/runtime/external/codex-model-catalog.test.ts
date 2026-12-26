import * as owner from "@cognia/agent-codex/model-catalog"

import * as entry from "./codex-model-catalog"

// What a valid request is, and what comes out, is tested where it is decided:
// `packages/agent-codex/src/model-catalog.test.ts`. A second copy of those cases
// here went stale as soon as Codex accepted another input modality.
it("is the Codex package's catalog and nothing else", () => {
  expect(entry.buildCodexModelCatalog).toBe(owner.buildCodexModelCatalog)
  expect({ ...entry }).toEqual({ ...owner })
})
