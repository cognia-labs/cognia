/**
 * Coverage for the External Bridge permission gate. Drives the "default
 * deny" semantics that protect user content from accidental exposure.
 */

import type { ExternalBridgeSettings } from "@cognia/plugin-contract/types/external-bridge/index"
import {
  checkRetrievalCall,
  checkRuntimeCall,
  checkScope,
  checkToolCall,
  requiredScopeForRuntimeEntity,
  requiredScopeForTool,
} from "./permission-gate"

function settings(overrides: Partial<ExternalBridgeSettings> = {}): ExternalBridgeSettings {
  return {
    enabled: overrides.enabled ?? true,
    enabledScopes: overrides.enabledScopes ?? ["memory:read", "issues:read"],
    bearerToken: overrides.bearerToken,
    httpPort: overrides.httpPort,
    tokenRotatedAt: overrides.tokenRotatedAt,
  }
}

describe("checkScope", () => {
  it("denies when settings is undefined (default deny)", () => {
    const result = checkScope(undefined, "memory:read")
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.reason).toMatch(/not configured/)
  })

  it("denies when bridge is disabled even if scope is whitelisted", () => {
    const result = checkScope(settings({ enabled: false }), "memory:read")
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.reason).toMatch(/disabled/)
  })

  it("denies when scope is not in the whitelist", () => {
    const result = checkScope(settings({ enabledScopes: ["memory:read"] }), "runtime:skills")
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.reason).toMatch(/runtime:skills/)
  })

  it("allows when scope is in the whitelist and bridge is enabled", () => {
    expect(checkScope(settings(), "memory:read")).toEqual({ allowed: true })
  })
})

describe("requiredScopeForTool", () => {
  it("returns the registered scope for known tools", () => {
    expect(requiredScopeForTool("memory_search")).toBe("memory:read")
    expect(requiredScopeForTool("issues_list")).toBe("issues:read")
    expect(requiredScopeForTool("computer_use")).toBe("mcp:computer-use")
  })

  it("returns undefined for unknown tools", () => {
    expect(requiredScopeForTool("does_not_exist")).toBeUndefined()
  })

  it("maps none of the removed Code Wiki tools (ADR-0115 §12)", () => {
    for (const name of ["wiki_search", "wiki_read", "rag_search"]) {
      expect(requiredScopeForTool(name)).toBeUndefined()
    }
  })
})

describe("checkToolCall", () => {
  it("denies unknown tools", () => {
    const result = checkToolCall(settings(), "frobnicate")
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.reason).toMatch(/unknown tool/)
  })

  it("delegates to checkScope for known tools", () => {
    expect(checkToolCall(settings(), "memory_search").allowed).toBe(true)
    expect(checkToolCall(settings({ enabledScopes: [] }), "memory_search").allowed).toBe(false)
  })

  it("denies known tools when bridge is undefined", () => {
    expect(checkToolCall(undefined, "memory_search").allowed).toBe(false)
  })
})

describe("requiredScopeForRuntimeEntity / checkRuntimeCall", () => {
  it("maps each known entity type", () => {
    expect(requiredScopeForRuntimeEntity("skill")).toBe("runtime:skills")
    expect(requiredScopeForRuntimeEntity("character")).toBe("runtime:characters")
    expect(requiredScopeForRuntimeEntity("twin")).toBe("runtime:twins")
    expect(requiredScopeForRuntimeEntity("plugin")).toBe("runtime:plugins")
    expect(requiredScopeForRuntimeEntity("agent-team")).toBe("runtime:agent-teams")
  })

  it("returns undefined for unknown entity types", () => {
    expect(requiredScopeForRuntimeEntity("widget")).toBeUndefined()
  })

  it("checkRuntimeCall denies unknown entity types", () => {
    const result = checkRuntimeCall(settings(), "widget")
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.reason).toMatch(/unknown runtime entity/)
  })

  it("checkRuntimeCall denies entities whose scope is OFF", () => {
    const result = checkRuntimeCall(settings({ enabledScopes: ["memory:read"] }), "skill")
    expect(result.allowed).toBe(false)
  })

  it("checkRuntimeCall allows when entity scope is enabled", () => {
    const result = checkRuntimeCall(settings({ enabledScopes: ["runtime:skills"] }), "skill")
    expect(result.allowed).toBe(true)
  })
})

describe("checkRetrievalCall", () => {
  it("proceeds with the granted domains and reports the rest", () => {
    const result = checkRetrievalCall(
      settings({ enabledScopes: ["retrieval:code", "retrieval:kb"] }),
      ["project", "code", "kb", "twin"]
    )
    expect(result.granted).toEqual(["code", "kb"])
    expect(result.notGranted).toEqual(["project", "twin"])
    expect(result.check).toEqual({ allowed: true })
    expect(result.scope).toBe("retrieval:code")
  })

  it("is refused only when no requested domain is granted", () => {
    const result = checkRetrievalCall(settings({ enabledScopes: ["retrieval:code"] }), [
      "twin",
      "kb",
    ])
    expect(result.granted).toEqual([])
    expect(result.check.allowed).toBe(false)
    if (!result.check.allowed) expect(result.check.reason).toMatch(/retrieval:twin/)
    expect(result.scope).toBe("retrieval:twin")
  })

  it("follows the master switch like every scope", () => {
    const result = checkRetrievalCall(
      settings({ enabled: false, enabledScopes: ["retrieval:code"] }),
      ["code"]
    )
    expect(result.check.allowed).toBe(false)
    if (!result.check.allowed) expect(result.check.reason).toMatch(/disabled/)
  })
})
