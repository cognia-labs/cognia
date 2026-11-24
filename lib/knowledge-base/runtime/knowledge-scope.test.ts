import type { ContextTurnContext } from "@/lib/modules/manifest-types"
import type { KnowledgeBaseSource } from "@/types/knowledge-base"
import { resolveKnowledgeScope } from "./knowledge-scope"

function turn(fields: Partial<ContextTurnContext> = {}): ContextTurnContext {
  return {
    session: { id: "s1" } as ContextTurnContext["session"],
    agent: { knowledgeBaseIds: ["kb", "kb2"] } as ContextTurnContext["agent"],
    settings: null,
    activeGoal: null,
    prompts: { snapshot: null, context: {} },
    host: "desktop",
    activeProject: null,
    query: { text: "how do refunds work?", embedding: null },
    hostDeps: {},
    grant: null,
    kernelRetrieval: { identityTexts: [] },
    ...fields,
  }
}

function source(id: string, fields: Partial<KnowledgeBaseSource> = {}): KnowledgeBaseSource {
  return { id, knowledgeBaseId: "kb", title: `Doc ${id}`, ...fields } as KnowledgeBaseSource
}

describe("resolveKnowledgeScope", () => {
  it("narrows the agent's bases by the capability grant and the caller's ceiling", () => {
    const scope = resolveKnowledgeScope(
      turn({
        grant: { schemaVersion: 1, knowledgeBases: { add: ["kb3"], remove: ["kb2"] } } as never,
        hostDeps: { knowledgeAccess: { allowedKnowledgeBaseIds: ["kb", "kb3"] } },
      })
    )
    expect(scope.knowledgeBaseIds).toEqual(["kb", "kb3"])
    expect(scope.access).toEqual({ allowedKnowledgeBaseIds: ["kb", "kb3"] })
  })

  it("reads no base for a run without an agent", () => {
    expect(resolveKnowledgeScope(turn({ agent: null })).knowledgeBaseIds).toEqual([])
  })

  it("authorizes only present sources of a base in scope", () => {
    const { authorize } = resolveKnowledgeScope(turn())
    expect(authorize(source("a"))).toBe(true)
    expect(authorize(undefined)).toBe(false)
    expect(authorize(source("a", { knowledgeBaseId: "unbound" }))).toBe(false)
  })

  it("applies the public entrypoint's document ACLs from the caller's ceiling", () => {
    const { authorize } = resolveKnowledgeScope(
      turn({ hostDeps: { knowledgeAccess: { entrypoint: "http" } } })
    )
    expect(authorize(source("a"))).toBe(false)
    expect(
      authorize(source("a", { acl: { visibility: "public" } } as Partial<KnowledgeBaseSource>))
    ).toBe(true)
  })

  it("layers the reading settings: the app's, then the agent's", () => {
    const scope = resolveKnowledgeScope(
      turn({
        settings: { knowledgeReading: { enabled: false, maxCalls: 10 } } as never,
        agent: { knowledgeBaseIds: ["kb"], knowledgeReading: { enabled: true } } as never,
      })
    )
    expect(scope.settings.enabled).toBe(true)
    expect(scope.settings.maxCalls).toBe(10)
  })
})
