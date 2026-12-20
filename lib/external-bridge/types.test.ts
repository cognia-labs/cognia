/**
 * Coverage for the External Bridge type re-exports + tool/scope maps.
 *
 * The maps drive the permission gate; if a tool name moves or a runtime
 * entity gains a new scope these tests fail loudly so the gate can't fall
 * out of sync with the handler implementations.
 */

import {
  ALL_BRIDGE_SCOPES,
  DEFAULT_ENABLED_SCOPES,
  DEFAULT_EXTERNAL_BRIDGE_SETTINGS,
  RETRIEVAL_BRIDGE_DOMAINS,
  RETRIEVAL_SCOPE_BY_DOMAIN,
  RUNTIME_ENTITY_TO_SCOPE,
  TOOL_TO_SCOPE,
  WORKFLOW_MCP_LIFECYCLE_TOOL_NAMES,
} from "./types"
import {
  withKnownBridgeScopes,
  type BridgeScope,
} from "@cognia/plugin-contract/types/external-bridge/index"

describe("external-bridge types", () => {
  it("ALL_BRIDGE_SCOPES contains every default scope", () => {
    for (const scope of DEFAULT_ENABLED_SCOPES) {
      expect(ALL_BRIDGE_SCOPES).toContain(scope)
    }
  })

  it("DEFAULT_ENABLED_SCOPES opens only code and project retrieval (ADR-0115 §12, D13)", () => {
    expect(DEFAULT_ENABLED_SCOPES).toEqual(["retrieval:code", "retrieval:project"])
  })

  it("names one scope per retrieval domain, each a known scope", () => {
    expect(RETRIEVAL_BRIDGE_DOMAINS).toEqual(["code", "project", "kb", "twin"])
    for (const domain of RETRIEVAL_BRIDGE_DOMAINS) {
      expect(RETRIEVAL_SCOPE_BY_DOMAIN[domain]).toBe(`retrieval:${domain}`)
      expect(ALL_BRIDGE_SCOPES).toContain(RETRIEVAL_SCOPE_BY_DOMAIN[domain])
    }
  })

  it("keeps no Code Wiki or RAG scope (ADR-0115 §12)", () => {
    expect(ALL_BRIDGE_SCOPES.filter((s) => /^(wiki|rag):/.test(s))).toEqual([])
    for (const name of ["wiki_search", "wiki_read", "rag_search"]) {
      expect(TOOL_TO_SCOPE).not.toHaveProperty(name)
    }
  })

  it("withKnownBridgeScopes drops stored scopes this build no longer serves", () => {
    const stored = {
      enabled: true,
      enabledScopes: ["wiki:cognia", "memory:read", "rag:twin"] as BridgeScope[],
    }
    expect(withKnownBridgeScopes(stored).enabledScopes).toEqual(["memory:read"])
    const clean = { enabled: true, enabledScopes: ["memory:read"] as BridgeScope[] }
    expect(withKnownBridgeScopes(clean)).toBe(clean)
  })

  it("declares workflow execution as an explicit opt-in scope", () => {
    expect(ALL_BRIDGE_SCOPES).toContain("workflow:run")
    expect(DEFAULT_ENABLED_SCOPES).not.toContain("workflow:run")
    expect(WORKFLOW_MCP_LIFECYCLE_TOOL_NAMES).toEqual([
      "workflow_list",
      "workflow_status",
      "workflow_events",
      "workflow_cancel",
    ])
  })

  it("DEFAULT_EXTERNAL_BRIDGE_SETTINGS starts disabled with default scopes", () => {
    expect(DEFAULT_EXTERNAL_BRIDGE_SETTINGS.enabled).toBe(false)
    expect(DEFAULT_EXTERNAL_BRIDGE_SETTINGS.bearerToken).toBeUndefined()
    expect(DEFAULT_EXTERNAL_BRIDGE_SETTINGS.enabledScopes).toEqual([...DEFAULT_ENABLED_SCOPES])
  })

  it("TOOL_TO_SCOPE maps each declared tool to a known scope", () => {
    for (const [tool, scope] of Object.entries(TOOL_TO_SCOPE)) {
      expect(typeof tool).toBe("string")
      expect(ALL_BRIDGE_SCOPES).toContain(scope)
    }
  })

  it("RUNTIME_ENTITY_TO_SCOPE covers all five runtime entity types", () => {
    expect(Object.keys(RUNTIME_ENTITY_TO_SCOPE).sort()).toEqual([
      "agent-team",
      "character",
      "plugin",
      "skill",
      "twin",
    ])
    for (const scope of Object.values(RUNTIME_ENTITY_TO_SCOPE)) {
      expect(ALL_BRIDGE_SCOPES).toContain(scope)
    }
  })
})
