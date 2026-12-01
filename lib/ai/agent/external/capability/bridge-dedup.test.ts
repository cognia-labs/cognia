import type { ExternalAgentCapabilityProfileV1 } from "@cognia/agent-contracts"
import {
  deduplicateExternalBridgeBuiltins,
  OVERLAPPING_EXTERNAL_BUILTIN_CATEGORIES,
} from "./bridge-dedup"

function makeProfile(
  ordinaryLevel: "native" | "equivalent" | "unsupported" | "unknown"
): ExternalAgentCapabilityProfileV1 {
  return {
    effective: {
      "tools.ordinary": { level: ordinaryLevel, source: "declared" },
    },
  } as unknown as ExternalAgentCapabilityProfileV1
}

describe("deduplicateExternalBridgeBuiltins", () => {
  const fullBuiltins = {
    coreFiles: true,
    fileExtras: true,
    git: true,
    process: true,
    shellAdvanced: true,
    environment: true,
    codeGraph: true,
    lsp: true,
    astGrep: true,
    webclone: true,
  }

  it("strips overlapping file/shell/git/environment categories when the external agent has native tools", () => {
    const deduped = deduplicateExternalBridgeBuiltins(fullBuiltins, makeProfile("native"), false)
    for (const category of OVERLAPPING_EXTERNAL_BUILTIN_CATEGORIES) {
      expect(deduped?.[category]).toBe(false)
    }
    expect(deduped?.codeGraph).toBe(true)
    expect(deduped?.lsp).toBe(true)
    expect(deduped?.astGrep).toBe(true)
    expect(deduped?.webclone).toBe(true)
    // Input is never mutated.
    expect(fullBuiltins.coreFiles).toBe(true)
  })

  it("keeps full built-ins when fullBridge opt-in is enabled", () => {
    const kept = deduplicateExternalBridgeBuiltins(fullBuiltins, makeProfile("native"), true)
    expect(kept).toEqual(fullBuiltins)
  })

  it("keeps full built-ins when the external agent lacks usable native ordinary tools", () => {
    expect(
      deduplicateExternalBridgeBuiltins(fullBuiltins, makeProfile("unsupported"), false)
    ).toEqual(fullBuiltins)
    expect(deduplicateExternalBridgeBuiltins(fullBuiltins, undefined, false)).toEqual(fullBuiltins)
  })
})
