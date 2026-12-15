/**
 * Resolve the composition for one outgoing turn (ADR-0117).
 *
 * This is the single place that turns "what the session selected" into "what
 * this turn actually runs as", and it is what `lib/claude/build-options.ts`
 * projects onto `SendOptions.execution.composition` for the sidecar to read.
 *
 * It exists as its own module rather than inline in the send path for one
 * reason: the send path is `async` and enormous, and a composition decision
 * buried in it would be untestable without standing up a whole send. Every
 * input here is explicit, so the resolution can be exercised directly.
 */

import { compositionForSession } from "@/stores/agent/agent-runtime-store"
import { appPresetCatalog } from "./app-preset-catalog"
import { resolveComposition } from "./resolve-composition"
import { digestPromptSurface, digestToolSurface, withCompositionDigest } from "./digest"
import type { PromptSurface, ToolSurfaceEntry } from "./digest"
import { isSandboxedPresentation } from "@/lib/ai/code-mode/availability"
// `AgentPermissionMode` is owned by the package root; `agent-composition`
// imports it as a dependency and does not re-export it.
import type { AgentPermissionMode } from "@cognia/agent-config-types"
import type {
  AgentCompositionSelectionV1,
  AgentPresetDefinitionV1,
  ResolvedAgentCompositionV1,
  ToolPresentationMode,
} from "@cognia/agent-config-types/agent-composition"

/** What a caller with no Host to ask may offer: the fail-closed answer. */
const NATIVE_ONLY: readonly ToolPresentationMode[] = Object.freeze(["native"])

export interface ResolveTurnCompositionInput {
  /** Absent for a turn with no session (e.g. a one-shot completion). */
  sessionId?: string
  /** The assembled prompt fields, exactly as the send carries them. */
  prompt?: PromptSurface
  /** The ordered tool surface this turn will offer. */
  tools?: readonly ToolSurfaceEntry[]
  /** Parent agent's resolved authority when this turn is a child. */
  ceiling?: AgentPermissionMode
  effectiveAuthority?: AgentPermissionMode
  /** `resolveAgentExecutionSpec()`'s fingerprint, so the two identities pair up. */
  executionFingerprint?: string
  /** Overrides for tests; production reads the catalog. */
  presets?: readonly AgentPresetDefinitionV1[]
  supportedOrchestrations?: import("./resolve-composition").ResolveCompositionInput["supportedOrchestrations"]
  selection?: AgentCompositionSelectionV1
  /**
   * What the execution Host can run. A list is used as given. A function is
   * the Host query, called only when the selection asks for a sandboxed
   * presentation, so a native turn never pays a Host round trip. Absent means
   * native only: the fail-closed answer for a caller with no Host to ask (the
   * CLI's agent definitions, whose sidecar is never handed a launcher).
   */
  supportedToolPresentations?:
    readonly ToolPresentationMode[] | (() => Promise<readonly ToolPresentationMode[]>)
}

/**
 * Resolve, then stamp the digest.
 *
 * The tool digest covers the projected surface at send time. This is why
 * the caller passes `visibility` per entry rather than this module inferring it
 * from the resolved presentation: in `both` presentation some tools are native
 * and one is the code entry point, and collapsing that would make two genuinely
 * different surfaces share a digest.
 */
export async function resolveTurnComposition(
  input: ResolveTurnCompositionInput = {}
): Promise<ResolvedAgentCompositionV1> {
  // The FULL app catalog, not just built-ins: a session whose selection names a
  // custom or plugin mode has to resolve to that preset here, or the turn runs
  // as Standard while the picker still shows the custom mode.
  const presets = input.presets ?? appPresetCatalog()
  const selection = input.selection ?? compositionForSession(input.sessionId)

  const base = {
    selection,
    presets,
    ceiling: input.ceiling,
    supportedOrchestrations: input.supportedOrchestrations,
    // The axes determine the final tool surface. Stamp both digests below.
    promptDigest: "",
    toolDigest: "",
    ...(input.executionFingerprint ? { executionFingerprint: input.executionFingerprint } : {}),
  }
  // The Host decides whether `code` is even on the table. Passing its answer
  // here is what makes the fail-closed rule reach the wire: a Host that cannot
  // sandbox resolves a `code` selection down to `native` with a warning, and
  // the sidecar is then told `native`.
  const supported = input.supportedToolPresentations
  let resolved: ReturnType<typeof resolveComposition>
  if (typeof supported === "function") {
    const requested = resolveComposition(base)
    if (!isSandboxedPresentation(requested.toolPresentation)) {
      resolved = requested
    } else {
      const offered = await supported()
      resolved = offered.includes(requested.toolPresentation)
        ? requested
        : resolveComposition({ ...base, supportedToolPresentations: offered })
    }
  } else {
    resolved = resolveComposition({ ...base, supportedToolPresentations: supported ?? NATIVE_ONLY })
  }

  if (input.effectiveAuthority) resolved.authority = input.effectiveAuthority
  const tools: readonly ToolSurfaceEntry[] = isSandboxedPresentation(resolved.toolPresentation)
    ? [
        ...(input.tools ?? []),
        {
          name: "run_code",
          schema: { presentation: resolved.toolPresentation },
          visibility: "code",
        },
      ]
    : (input.tools ?? [])
  const [promptDigest, toolDigest] = await Promise.all([
    digestPromptSurface(input.prompt ?? {}),
    digestToolSurface(tools),
  ])
  return withCompositionDigest({ ...resolved, promptDigest, toolDigest })
}

/**
 * Build the tool-surface entries for a turn from a plain list of tool names.
 *
 * A convenience for call sites that do not have schemas to hand. It records
 * `schema: null` rather than omitting the field, so a surface digested without
 * schemas can never collide with the same tools digested with them.
 */
export function toolSurfaceFromNames(
  names: readonly string[],
  visibility: ToolSurfaceEntry["visibility"] = "native"
): ToolSurfaceEntry[] {
  return names.map((name) => ({ name, schema: null, visibility }))
}
