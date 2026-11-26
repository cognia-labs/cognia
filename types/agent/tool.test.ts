/**
 * `BuiltInToolName` is a documentation surface with no runtime reader, which is
 * exactly how eleven artifact/canvas names sat in it for a long time with no
 * implementation anywhere — while both message-conversion paths already knew
 * how to render their results.
 *
 * This test turns that arm into a pinned contract: a name here that no manifest
 * ships fails, and a shipped tool missing from here fails too.
 */
import {
  buildArtifactManifestEntries,
  buildCanvasManifestEntries,
} from "@/lib/artifacts/agent-tools"
import type { BuiltInToolName } from "./tool"
import { projectHistoryToolEntries } from "@/lib/memory/project-history-tool"
import { buildPetManifestEntries } from "@/lib/pet/agent-tools"
import { contributedToolPluginId } from "@/lib/ai/agent/execution/contributions/tool-contributions"
import { buildMediaManifestEntries } from "@/lib/media/agent-tools"
import retrievalModule from "@/lib/retrieval/module"

// The artifact/canvas arm, restated as a value so it can be compared. If the
// union changes, this list must change with it — a `satisfies` keeps the two
// from drifting apart in the direction TypeScript can see.
const DECLARED_ARTIFACT_TOOLS = [
  "canvas_create",
  "canvas_update",
  "canvas_read",
  "canvas_open",
  "artifact_create",
  "artifact_update",
  "artifact_read",
  "artifact_delete",
  "artifact_capture",
] as const satisfies readonly BuiltInToolName[]

describe("declared artifact/canvas tool names", () => {
  it("match the tools actually shipped in the manifests", () => {
    const shipped = [...buildArtifactManifestEntries(), ...buildCanvasManifestEntries()].map(
      (entry) => entry.name
    )
    expect([...shipped].sort()).toEqual([...DECLARED_ARTIFACT_TOOLS].sort())
  })

  it("no longer declares the three retired names", () => {
    const retired = ["artifact_search", "artifact_render", "artifact_export"]
    for (const name of retired) {
      expect(DECLARED_ARTIFACT_TOOLS as readonly string[]).not.toContain(name)
    }
  })
})

// Same contract for the project-context deep path: the name in the union and
// the name in the shipped manifest are one fact, so they are compared rather
// than maintained twice.
const DECLARED_PROJECT_HISTORY_TOOLS = [
  "project_history_search",
] as const satisfies readonly BuiltInToolName[]

describe("declared project-history tool names", () => {
  it("match the tool actually shipped in the manifest", () => {
    const shipped = projectHistoryToolEntries().map((entry) => entry.name)
    expect([...shipped].sort()).toEqual([...DECLARED_PROJECT_HISTORY_TOOLS].sort())
  })

  it("travels under the memory module's plugin id", () => {
    expect(contributedToolPluginId("memory")).toBe("cognia-memory-builtin")
  })
})

// The pet arm, restated the same way. `pet_status` and friends went in with an
// implementation, and this keeps it that way.
const DECLARED_PET_TOOLS = [
  "pet_status",
  "pet_care",
  "pet_say",
  "pet_reward",
  "pet_show",
] as const satisfies readonly BuiltInToolName[]

describe("declared pet tool names", () => {
  it("match the tools actually shipped in the manifest", () => {
    const shipped = buildPetManifestEntries().map((entry) => entry.name)
    expect([...shipped].sort()).toEqual([...DECLARED_PET_TOOLS].sort())
  })

  it("travel under the plugin id the relay has always routed them under", () => {
    // The kernel stamps a module's tools with it (ADR-0250 §14 amendment).
    expect(contributedToolPluginId("pet")).toBe("cognia-pet-builtin")
  })
})

// The video arm (ADR-0205). `video_generate` / `video_status` sat in the union
// with no implementation; they now ship, and this keeps the two one fact.
const DECLARED_MEDIA_TOOLS = [
  "video_generate",
  "video_status",
] as const satisfies readonly BuiltInToolName[]

describe("declared media tool names", () => {
  it("match the tools actually shipped in the manifest", () => {
    const shipped = buildMediaManifestEntries().map((entry) => entry.name)
    expect([...shipped].sort()).toEqual([...DECLARED_MEDIA_TOOLS].sort())
  })

  it("travel under the plugin id the relay has always routed them under", () => {
    // The kernel stamps a module's tools with it (ADR-0250 §14 amendment).
    expect(contributedToolPluginId("media")).toBe("cognia-media-builtin")
  })
})

// The retrieval arm (ADR-0115 §12). `rag_search` and `list_rag_collections`
// sat here long after the RAG tools they named were gone; the arm now names the
// tools the retrieval module declares, and this keeps the two one fact.
const DECLARED_RETRIEVAL_TOOLS = [
  "retrieval_search",
  "retrieval_list_sources",
  "retrieval_read_outline",
  "retrieval_read",
  "retrieval_locate",
] as const satisfies readonly BuiltInToolName[]

describe("declared retrieval tool names", () => {
  it("match the tools the retrieval module declares", () => {
    const declared = Object.keys(retrievalModule.tools?.declare ?? {})
    expect([...declared].sort()).toEqual([...DECLARED_RETRIEVAL_TOOLS].sort())
  })

  it("no longer declare the retired RAG names", () => {
    for (const name of ["rag_search", "list_rag_collections"]) {
      expect(DECLARED_RETRIEVAL_TOOLS as readonly string[]).not.toContain(name)
    }
  })
})
