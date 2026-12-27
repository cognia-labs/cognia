/**
 * In-turn multi-model coding collaboration for Cognia's AI SDK runtime:
 *
 * 1. **Advisor mode (`mode: "advisor"`, Economic / Lite)**
 *    The economic executor keeps full edit & test authority in one conversation
 *    and may call `consult_advisor` on demand. The advisor runs with ZERO tools
 *    (no recursion, no writes), passes `hasNoLeakingPiiDeep`, propagates the
 *    turn's AbortSignal, reserves through `runLedgeredSideCall` when ledgered,
 *    and is bounded by `maxConsultations` (default 3).
 *
 * 2. **Plan-Execute mode (`mode: "plan_execute"`, Balanced / Max)**
 *    Read-only strong planner (`plan` phase) investigates and issues a 4-part
 *    handoff brief (`handoff_to_executor`); sole-writer economic executor
 *    (`execute` phase) implements and tests within `allowedPaths`, and returns
 *    to the planner on either active handback (`handback_to_planner`) or a
 *    hard per-segment step cap (`maxExecutorStepsPerSegment`) strictly at safe
 *    between-leg tool-settlement boundaries.
 *
 * 3. **A → B → A Cache-Preserving Projection (`projectConversationForModel`)**
 *    Canonical conversation entries are append-only and tagged with their
 *    producing `(providerId, model, role)`. Before each leg, the runtime
 *    projects a model-specific view without mutating the canonical log:
 *    - keeps own reasoning parts when returning to the same `(providerId, model)`,
 *    - strips foreign reasoning/thinking blocks when switching models,
 *    - guarantees strict tool-call ↔ tool-result ID pairing,
 *    - stamps isolated per-role cache keys (`<sid>:planner` / `<sid>:executor`).
 */

import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { tool } from "ai"
import { parse as parseBash } from "unbash"
import { z } from "zod"
import { hasNoLeakingPiiDeep } from "@cognia/redact"

import { BUILTIN_SERVER_NAME } from "../../policy/tool-catalog/catalog.ts"
import { getAiSdkToolSource, markAiSdkToolSource } from "../../tools/adapters/ai-sdk-tool-search.ts"
import { isProgrammaticReadOnly } from "../../tools/builtin/run-code/eligibility.ts"
import type { ConversationMessage } from "../../shared/wire/conversation.ts"
import { sanitizeToolMessagePairs } from "../../context/tool-message-pairing.ts"
import type {
  FusionCollaborationConfig,
  FusionCollaborationRoleSpec,
} from "../../shared/wire/inbound.ts"
import type {
  AdapterCredentials,
  ProtocolAdapter,
} from "../../providers/protocol-adapters/types.ts"
import type { ProtocolExecChannel } from "../../providers/protocol-adapters/code-adapter.ts"
import { resolveAdapter } from "../../providers/protocol-adapters/registry.ts"
import {
  drainSideCallStream,
  estimatePromptTokens,
  rawUsageFromAiSdk,
  runLedgeredSideCall,
  type CallLedgerGate,
  type RawUsage,
} from "../common/call-ledger-gate.ts"
import { errorToMessage, record } from "./messages.ts"

export const DEFAULT_MAX_ADVISOR_CONSULTATIONS = 3
export const DEFAULT_ADVISOR_MAX_OUTPUT_TOKENS = 1_024
export const DEFAULT_MAX_EXECUTOR_STEPS_PER_SEGMENT = 15
export const DEFAULT_MAX_REPLAN_CYCLES = 3

export const ADVISOR_TOOL_NAME = "consult_advisor"
export const HANDOFF_TOOL_NAME = "handoff_to_executor"
export const HANDBACK_TOOL_NAME = "handback_to_planner"

export type CollaborationRole = "planner" | "executor" | "advisor"

export interface RoleUsageTotals {
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  missingUsageCalls: number
  providerId: string
  model: string
}

export interface HandoffBrief {
  coreRules: string[]
  allowedPaths: string[]
  verificationCriteria: string[]
  handbackConditions: string[]
  keySnippets?: string
}

export interface HandbackPayload {
  reason: string
  evidence: string
  attemptedSummary: string
  requestedScopeExpansion?: string[]
}

export interface CanonicalEntryOrigin {
  role: "system" | "user" | "planner" | "executor" | "tool"
  providerId?: string
  model?: string
}

export interface CanonicalLogEntry {
  origin: CanonicalEntryOrigin
  message: ConversationMessage
}

export interface ProjectionTarget {
  providerId: string
  model: string
  protocol: string
  role: "planner" | "executor"
  sessionId: string
  cacheOptimizationEnabled: boolean
}

export interface ProjectedConversation {
  messages: ConversationMessage[]
  providerOptions?: Record<string, Record<string, unknown>>
}

function emptyRoleTotals(providerId: string, model: string): RoleUsageTotals {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    missingUsageCalls: 0,
    providerId,
    model,
  }
}

function observeRoleUsage(totals: RoleUsageTotals, usage: RawUsage | null): void {
  totals.calls += 1
  if (!usage) {
    totals.missingUsageCalls += 1
    return
  }
  totals.inputTokens += usage.inputTokens
  totals.outputTokens += usage.outputTokens
  totals.cacheReadTokens += usage.cacheReadTokens ?? 0
  totals.cacheWriteTokens +=
    (usage.cacheWrite5mTokens ?? 0) +
    (usage.cacheWrite1hTokens ?? 0) +
    (usage.cacheWriteTokens ?? 0)
}

function sessionDigest(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 16)
}

function isReasoningPart(part: unknown): boolean {
  if (!part || typeof part !== "object") return false
  const t = String((part as { type?: unknown }).type ?? "")
  return t === "reasoning" || t === "reasoning-file" || t === "redacted-reasoning"
}

function extractToolCallIds(msg: ConversationMessage): string[] {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return []
  const ids: string[] = []
  for (const part of msg.content) {
    const p = record(part)
    if (p.type === "tool-call" && typeof p.toolCallId === "string" && p.toolCallId) {
      ids.push(p.toolCallId)
    }
  }
  return ids
}

function extractToolResultIds(msg: ConversationMessage): string[] {
  if (msg.role !== "tool" || !Array.isArray(msg.content)) return []
  const ids: string[] = []
  for (const part of msg.content) {
    const p = record(part)
    if (p.type === "tool-result" && typeof p.toolCallId === "string" && p.toolCallId) {
      ids.push(p.toolCallId)
    }
  }
  return ids
}

/**
 * Project the append-only canonical conversation log into a model-specific
 * request history without mutating the canonical entries:
 * - Same `(providerId, model)` retains its own reasoning blocks so returning
 *   A → B → A preserves A's earlier prefix bytes.
 * - Foreign reasoning/thinking blocks are stripped so Model B never sees A's
 *   private chain-of-thought or opaque provider signatures.
 * - Tool-call / tool-result IDs are validated so only paired calls survive.
 * - Role-isolated prompt cache options (`promptCacheKey` / `cacheControl`) are
 *   computed without cross-role cache eviction.
 */
export function projectConversationForModel(
  entries: readonly CanonicalLogEntry[],
  target: ProjectionTarget
): ProjectedConversation {
  const projected: ConversationMessage[] = []
  const seenCallIds = new Set<string>()
  const seenResultIds = new Set<string>()

  // First pass: collect all valid paired toolCallIds across the log.
  for (const entry of entries) {
    for (const id of extractToolCallIds(entry.message)) seenCallIds.add(id)
    for (const id of extractToolResultIds(entry.message)) seenResultIds.add(id)
  }
  const pairedIds = new Set<string>()
  for (const id of seenCallIds) {
    if (seenResultIds.has(id)) pairedIds.add(id)
  }

  for (const entry of entries) {
    const msg = entry.message
    const sameModel =
      entry.origin.providerId === target.providerId && entry.origin.model === target.model

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const keptParts: unknown[] = []
      for (const part of msg.content) {
        if (isReasoningPart(part)) {
          if (sameModel) keptParts.push(part)
          continue
        }
        const p = record(part)
        if (p.type === "tool-call") {
          if (typeof p.toolCallId === "string" && pairedIds.has(p.toolCallId)) {
            // Strip foreign provider-specific call metadata when crossing models.
            if (!sameModel && "providerOptions" in p) {
              const { providerOptions: _drop, ...clean } = p
              keptParts.push(clean)
            } else {
              keptParts.push(part)
            }
          }
          continue
        }
        if (!sameModel && part && typeof part === "object" && "providerOptions" in part) {
          const { providerOptions: _drop, ...clean } = part as Record<string, unknown>
          keptParts.push(clean)
        } else {
          keptParts.push(part)
        }
      }
      if (keptParts.length === 0) continue
      const { providerOptions: _msgOpts, ...baseMsg } = msg
      projected.push({
        ...baseMsg,
        ...(sameModel && msg.providerOptions ? { providerOptions: msg.providerOptions } : {}),
        content: keptParts,
      })
      continue
    }

    if (msg.role === "tool" && Array.isArray(msg.content)) {
      const keptResults = msg.content.filter((part) => {
        const p = record(part)
        return (
          p.type !== "tool-result" ||
          (typeof p.toolCallId === "string" && pairedIds.has(p.toolCallId))
        )
      })
      if (keptResults.length === 0) continue
      const { providerOptions: _toolOpts, ...baseTool } = msg
      projected.push({
        ...baseTool,
        ...(sameModel && msg.providerOptions ? { providerOptions: msg.providerOptions } : {}),
        content: keptResults,
      })
      continue
    }

    // Strip foreign `providerOptions` (e.g. Anthropic `cacheControl`) on system
    // and user entries so non-Anthropic providers never receive foreign metadata.
    const { providerOptions: _msgOpts, ...cleanMsg } = msg
    projected.push(
      sameModel && msg.providerOptions
        ? { ...cleanMsg, providerOptions: msg.providerOptions }
        : { ...cleanMsg }
    )
  }

  // Enforce strict adjacency of assistant tool-call -> tool-result pairs.
  const sanitized = sanitizeToolMessagePairs(projected)

  let providerOptions: Record<string, Record<string, unknown>> | undefined

  if (target.cacheOptimizationEnabled) {
    if (target.protocol === "anthropic" && sanitized.length > 0) {
      // Tag the last leading system prompt entry for static system prefix caching,
      // plus the tail message for rolling conversation caching.
      let lastLeadingSystemIdx = -1
      for (let i = 0; i < sanitized.length; i += 1) {
        if (sanitized[i]!.role === "system") lastLeadingSystemIdx = i
        else break
      }
      if (lastLeadingSystemIdx >= 0) {
        const sysMsg = sanitized[lastLeadingSystemIdx]!
        sanitized[lastLeadingSystemIdx] = {
          ...sysMsg,
          providerOptions: {
            ...record(sysMsg.providerOptions),
            anthropic: {
              ...record(record(sysMsg.providerOptions).anthropic),
              cacheControl: { type: "ephemeral" },
            },
          },
        }
      }
      const lastIdx = sanitized.length - 1
      if (lastIdx !== lastLeadingSystemIdx) {
        const last = sanitized[lastIdx]!
        sanitized[lastIdx] = {
          ...last,
          providerOptions: {
            ...record(last.providerOptions),
            anthropic: {
              ...record(record(last.providerOptions).anthropic),
              cacheControl: { type: "ephemeral" },
            },
          },
        }
      }
    } else if (target.protocol === "openai") {
      providerOptions = {
        openai: {
          promptCacheKey: `cognia-collab-${sessionDigest(target.sessionId)}-${target.role}`,
        },
      }
    }
  }

  return {
    messages: sanitized,
    ...(providerOptions ? { providerOptions } : {}),
  }
}

// ── Read-only planner tool filter & executor scope guard ─────────────────────

const WRITE_PATH_ARG_KEYS = [
  "file_path",
  "filePath",
  "path",
  "target_file",
  "targetPath",
  "notebook_path",
  "notebookPath",
  "oldPath",
  "newPath",
  "destination",
  "dest",
] as const

/** The catalog's read-only declaration is trusted only for built-in definitions.
 * MCP annotations and names alone cannot establish read-only authority. */
export function isReadOnlyToolForPlanner(name: string, definition: unknown): boolean {
  const annotations = record(record(definition).annotations)
  return (
    getAiSdkToolSource(definition)?.serverName === BUILTIN_SERVER_NAME &&
    annotations.readOnlyHint !== false &&
    annotations.destructiveHint !== true &&
    isProgrammaticReadOnly(name.toLowerCase())
  )
}

/** Filter a session tool map down to strictly read-only tools for the Planner. */
export function filterReadOnlyToolsForPlanner(
  tools: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, def] of Object.entries(tools)) {
    if (isReadOnlyToolForPlanner(name, def)) out[name] = def
  }
  return out
}

const DEFAULT_SCOPE_WORKSPACE_ROOT = "/__cognia_scope_root__"

function canonicalizeWithinRoot(inputPath: string, workspaceRoot: string): string | null {
  const raw = inputPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/\*+$/, "")
  if (!raw) return null
  if (raw === "." || raw === "*") return ""
  const root = path.posix.resolve(workspaceRoot.replace(/\\/g, "/"))
  const resolved = path.posix.isAbsolute(raw)
    ? path.posix.resolve(raw)
    : path.posix.resolve(root, raw)
  const rel = path.posix.relative(root, resolved)
  // Reject any path that escapes the workspace root (e.g. `..` traversal or `/tmp/evil`).
  if (rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel)) {
    return null
  }
  return rel
}

/**
 * Check whether `requestedPath` canonically resolves inside `workspaceRoot`
 * AND inside at least one file/directory prefix in `allowedPaths`.
 * Strictly prevents `..` path traversal and substring/suffix spoofing.
 */
export function isPathWithinAllowedScope(
  requestedPath: string,
  allowedPaths: readonly string[],
  workspaceRoot: string = DEFAULT_SCOPE_WORKSPACE_ROOT
): boolean {
  if (allowedPaths.length === 0) return true
  const canonicalReq = canonicalizeWithinRoot(requestedPath, workspaceRoot)
  if (canonicalReq === null) return false
  for (const allowedRaw of allowedPaths) {
    const canonicalAllowed = canonicalizeWithinRoot(allowedRaw, workspaceRoot)
    if (canonicalAllowed === null) continue
    if (canonicalAllowed === "") return true
    if (canonicalReq === canonicalAllowed || canonicalReq.startsWith(`${canonicalAllowed}/`)) {
      return true
    }
  }
  return false
}

const SHELL_WRITE_REDIRECTS: ReadonlySet<unknown> = new Set([">", ">>", ">|", "<>", "&>", "&>>"])
const SAFE_SHELL_REDIRECT_TARGETS = /^\/dev\/(?:null|stdout|stderr|fd\/\d+)$/
const SHELL_TOOL_NAME_PATTERN =
  /^(?:bash|sandbox_bash|shell|shell_execute_advanced|run_command|exec)$/i

/**
 * Structurally parse a shell command with `unbash` (AST, never brittle regexes)
 * and extract concrete file write targets from output redirections and file-mutating
 * commands (`tee`, `cp`, `mv`, `rm`, `touch`, `truncate`, `sed -i`, `perl -i`).
 * Read-only and verification commands (`pnpm test`, `jest`, `cargo test`, `git diff`,
 * `rg`, `ls`, `cat`) return `[]` and execute unimpeded.
 */
export function extractShellWriteTargets(command: string): string[] {
  if (!command.trim()) return []
  let ast: ReturnType<typeof parseBash>
  try {
    ast = parseBash(command)
  } catch {
    return []
  }
  const targets: string[] = []
  const seen = new WeakSet<object>()

  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return
    if (seen.has(value)) return
    seen.add(value)
    const node = value as {
      type?: unknown
      name?: { value?: unknown }
      suffix?: Array<{ value?: unknown }>
      operator?: unknown
      target?: { value?: unknown }
      parts?: unknown
      indexParts?: unknown
    }

    if (SHELL_WRITE_REDIRECTS.has(node.operator) && typeof node.target?.value === "string") {
      const dest = node.target.value.trim()
      if (dest && !SAFE_SHELL_REDIRECT_TARGETS.test(dest)) targets.push(dest)
    }

    if (node.type === "Command" && typeof node.name?.value === "string") {
      const bin = path.posix.basename(node.name.value)
      const args = Array.isArray(node.suffix)
        ? node.suffix
            .map((s) => (typeof s?.value === "string" ? s.value : ""))
            .filter((s) => s.length > 0)
        : []
      const positional = args.filter((a) => !a.startsWith("-"))

      if (bin === "tee" || bin === "touch" || bin === "rm" || bin === "truncate") {
        targets.push(...positional)
      } else if (bin === "cp" || bin === "install") {
        if (positional.length >= 2) targets.push(positional[positional.length - 1]!)
      } else if (bin === "mv") {
        targets.push(...positional)
      } else if (bin === "sed" || bin === "perl") {
        const hasInPlace = args.some(
          (a) =>
            a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place=")
        )
        if (hasInPlace) {
          // Skip flags (and -e / -f / -i backup-suffix args); trailing file args are write targets.
          const files: string[] = []
          let sawScript = false
          for (let i = 0; i < args.length; i += 1) {
            const tok = args[i]!
            if (tok === "-e" || tok === "-f") {
              sawScript = true
              i += 1
              continue
            }
            if (
              tok === "-i" &&
              bin === "sed" &&
              args[i + 1] !== undefined &&
              !args[i + 1]!.startsWith("-")
            ) {
              // BSD `sed -i "" 's/a/b/' file`: consume optional empty/extension suffix when >= 2 args follow.
              if (
                args.length - (i + 1) >= 2 &&
                (args[i + 1] === "" || args[i + 1]!.startsWith("."))
              ) {
                i += 1
                continue
              }
            }
            if (tok.startsWith("-")) continue
            if (!sawScript) {
              sawScript = true
              continue
            }
            files.push(tok)
          }
          targets.push(...files)
        }
      }
    }

    for (const child of Object.values(value)) visit(child)
    try {
      if (Array.isArray(node.parts)) visit(node.parts)
      if (Array.isArray(node.indexParts)) visit(node.indexParts)
    } catch {
      // Ignore lazy expansion errors on malformed shell fragments.
    }
  }

  visit(ast)
  return targets
}

/** Extract all target file paths from flat keys, nested edit/file arrays, unified diffs, and shell ASTs. */
function extractMutatingTargetPaths(toolName: string, input: Record<string, unknown>): string[] {
  const paths: string[] = []
  const collectFromObj = (obj: Record<string, unknown>) => {
    for (const key of WRITE_PATH_ARG_KEYS) {
      const candidate = obj[key]
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        paths.push(candidate.trim())
      }
    }
  }
  collectFromObj(input)
  if (toolName === "ast_grep_replace" && input.dry_run !== false) return []
  if (toolName === "ast_grep_replace" && (!Array.isArray(input.paths) || !input.paths.length)) {
    paths.push(".")
  }
  if (toolName === "file_move" && typeof input.source === "string") {
    paths.push(input.source)
  }
  for (const arrayKey of ["edits", "files", "changes", "operations", "paths"] as const) {
    const list = input[arrayKey]
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === "string") paths.push(item)
        else if (item && typeof item === "object") collectFromObj(item as Record<string, unknown>)
      }
    }
  }
  for (const patchKey of ["patch", "diff", "patchText"] as const) {
    const patch = input[patchKey]
    if (typeof patch === "string" && patch.length > 0) {
      for (const line of patch.split(/\r?\n/)) {
        const header =
          /^(?:\+\+\+|---|\*\*\* (?:Update|Add|Delete) File:)\s+(?:[ab]\/)?([^\t\r\n]+)/.exec(line)
        const file = header?.[1]?.trim()
        if (file && file !== "/dev/null") paths.push(file)
      }
    }
  }
  if (SHELL_TOOL_NAME_PATTERN.test(toolName)) {
    const cmd =
      typeof input.command === "string"
        ? input.command
        : typeof input.cmd === "string"
          ? input.cmd
          : ""
    if (cmd) paths.push(...extractShellWriteTargets(cmd))
  }
  return paths
}

/**
 * Wrap file-mutating tools during `execute` to enforce:
 * 1. Canonical `allowedPaths` boundary (`SCOPE_BOUNDARY_EXCEEDED`), preventing
 *    `..` traversal, substring spoofing, multi-edit & patch escapes.
 * 2. At-most-once write receipts by `toolCallId` (`DUPLICATE_WRITE_BLOCKED`) so
 *    retries/replays after network hiccups or phase switches never double-write.
 */
export function wrapExecutorToolsWithScopeGuard(
  tools: Record<string, unknown>,
  getAllowedPaths: () => readonly string[],
  dispatchedWriteCallIds: Set<string> = new Set(),
  workspaceRoot: string = DEFAULT_SCOPE_WORKSPACE_ROOT
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, definition] of Object.entries(tools)) {
    const def = record(definition)
    const execute = def.execute as
      ((input: Record<string, unknown>, context?: unknown) => unknown) | undefined
    if (!execute || isReadOnlyToolForPlanner(name, definition)) {
      out[name] = definition
      continue
    }
    out[name] = {
      ...def,
      execute: async (input: Record<string, unknown>, context?: unknown) => {
        const ctx = record(context)
        const toolCallId =
          typeof ctx.toolCallId === "string" && ctx.toolCallId.length > 0 ? ctx.toolCallId : null
        if (toolCallId && dispatchedWriteCallIds.has(toolCallId)) {
          return {
            ok: false,
            code: "DUPLICATE_WRITE_BLOCKED",
            toolCallId,
            instruction:
              "This write tool call receipt was already dispatched. Do not duplicate the write; inspect the workspace state before continuing.",
          }
        }
        const allowed = getAllowedPaths()
        if (allowed.length > 0 && input && typeof input === "object") {
          const targets = extractMutatingTargetPaths(name, input)
          for (const candidate of targets) {
            if (!isPathWithinAllowedScope(candidate, allowed, workspaceRoot)) {
              return {
                ok: false,
                code: "SCOPE_BOUNDARY_EXCEEDED",
                requestedPath: candidate,
                allowedPaths: [...allowed],
                instruction:
                  "This path is outside the planner's allowedPaths. Stop writing and call handback_to_planner with requestedScopeExpansion so the planner and user can approve expanding scope.",
              }
            }
          }
        }
        if (toolCallId) dispatchedWriteCallIds.add(toolCallId)
        return execute(input, context)
      },
    }
    const source = getAiSdkToolSource(definition)
    if (source) markAiSdkToolSource(out[name], source)
  }
  return out
}

// ── Shared adapter resolution for secondary roles ────────────────────────────

export interface ResolveRoleAdapterDeps {
  fallbackAdapter: ProtocolAdapter
  fallbackProtocol: string | null
  fallbackProviderId: string
  fallbackModel: string
  fallbackCredentials: AdapterCredentials
  sessionId: string
  emit: (event: Record<string, unknown>) => void
  pendingProtocolExecs?: Map<string, ProtocolExecChannel>
  hostRpc?: {
    call(
      method: string,
      params: Record<string, unknown>,
      opts?: { timeoutMs?: number }
    ): Promise<unknown>
  } | null
}

function resolveRoleRuntime(
  spec: FusionCollaborationRoleSpec | undefined,
  deps: ResolveRoleAdapterDeps
) {
  const defaultProtocol = deps.fallbackProtocol ?? "openai"
  if (!spec) {
    return {
      adapter: deps.fallbackAdapter,
      protocol: defaultProtocol,
      providerId: deps.fallbackProviderId,
      model: deps.fallbackModel,
      credentials: deps.fallbackCredentials,
      modelParams: {} as Record<string, unknown>,
      maxOutputTokens: undefined as number | undefined,
    }
  }
  const protocol = spec.protocol ?? defaultProtocol
  const adapter =
    protocol === defaultProtocol && !spec.protocolAdapterSpec
      ? deps.fallbackAdapter
      : (resolveAdapter(protocol, spec.protocolAdapterSpec, {
          ...(deps.hostRpc
            ? {
                nativeCall: (method: string, params: Record<string, unknown>) =>
                  deps.hostRpc!.call(method, params, { timeoutMs: 70_000 }),
              }
            : {}),
          emit: deps.emit,
          sessionId: deps.sessionId,
          pendingProtocolExecs: deps.pendingProtocolExecs ?? new Map(),
        }) ?? deps.fallbackAdapter)
  return {
    adapter,
    protocol,
    providerId: spec.providerId || deps.fallbackProviderId,
    model: spec.model || deps.fallbackModel,
    credentials: spec.credentials ?? deps.fallbackCredentials,
    modelParams: spec.modelParams ?? {},
    maxOutputTokens: spec.maxOutputTokens,
  }
}

// ── P1-A: Advisor Consultation Controller (Economic / Lite) ──────────────────

const ADVISOR_SYSTEM_PROMPT = [
  "You are a concise, senior technical advisor supporting a coding executor in the same task.",
  "You have NO tools and cannot edit files or run commands.",
  "Give concrete, minimal, actionable guidance grounded strictly in the findings and failure evidence provided.",
  "If the minimal fix already passes tests, confirm and do NOT suggest speculative refactoring.",
  "Highlight hidden edge cases, invariants, or root causes in under 250 words.",
].join("\n")

export interface AdvisorControllerDeps extends ResolveRoleAdapterDeps {
  config: FusionCollaborationConfig
  sdkSessionId: string
  ledgerGate?: CallLedgerGate | null
  abortSignal: AbortSignal
  streamTextOverride?: (args: Record<string, unknown>) => unknown
  emitEvent: (event: Record<string, unknown>) => void
}

export function createAdvisorCollabController(deps: AdvisorControllerDeps) {
  const maxConsultations = Math.max(
    1,
    Math.floor(deps.config.maxConsultations ?? DEFAULT_MAX_ADVISOR_CONSULTATIONS)
  )
  const executorRuntime = resolveRoleRuntime(deps.config.executor, deps)
  const advisorRuntime = resolveRoleRuntime(deps.config.advisor, deps)
  const executorUsage = emptyRoleTotals(executorRuntime.providerId, executorRuntime.model)
  const advisorUsage = emptyRoleTotals(advisorRuntime.providerId, advisorRuntime.model)
  let consultationsUsed = 0

  const emitCollab = (payload: Record<string, unknown>) => {
    deps.emitEvent({
      type: "system",
      subtype: "fusion_collab",
      uuid: randomUUID(),
      session_id: deps.sdkSessionId,
      mode: "advisor",
      ...payload,
    })
  }

  emitCollab({
    event: "session_started",
    activeRole: "executor",
    executorModel: executorRuntime.model,
    executorProvider: executorRuntime.providerId,
    advisorModel: advisorRuntime.model,
    advisorProvider: advisorRuntime.providerId,
    maxConsultations,
  })

  const advisorTool = tool({
    description:
      "Consult the strong technical advisor (zero-tool, read-only guidance) when stuck on a root cause, subtle edge case, or repeated test failure. Keep the question concrete with failure evidence. Limited calls per turn.",
    inputSchema: z.object({
      question: z.string().min(1).describe("Specific technical question or blocker."),
      currentFindings: z
        .string()
        .min(1)
        .describe("Concise summary of code and invariants inspected."),
      attemptedFixes: z.string().optional().describe("What was already tried."),
      failureEvidence: z.string().optional().describe("Exact failing test output or error trace."),
    }),
    execute: async (input) => {
      if (deps.abortSignal.aborted) {
        return { ok: false, status: "cancelled", advice: "Turn was cancelled." }
      }
      if (consultationsUsed >= maxConsultations) {
        emitCollab({
          event: "advisor_consulted",
          status: "limit_reached",
          consultationIndex: consultationsUsed,
          maxConsultations,
          role: "advisor",
          model: advisorRuntime.model,
          providerId: advisorRuntime.providerId,
          questionSummary: input.question.slice(0, 140),
        })
        return {
          ok: false,
          status: "limit_reached",
          consultationsUsed,
          maxConsultations,
          advice: `Advisor consultation limit (${maxConsultations}) reached for this turn. Continue solving and verifying with your existing evidence.`,
        }
      }

      const consultationIndex = consultationsUsed + 1
      const userPrompt = [
        `Question:\n${input.question}`,
        `Current findings:\n${input.currentFindings}`,
        ...(input.attemptedFixes ? [`Attempted fixes:\n${input.attemptedFixes}`] : []),
        ...(input.failureEvidence ? [`Failure evidence:\n${input.failureEvidence}`] : []),
      ].join("\n\n")

      const messages: ConversationMessage[] = [
        { role: "system", content: ADVISOR_SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ]

      if (!hasNoLeakingPiiDeep(messages)) {
        emitCollab({
          event: "advisor_consulted",
          status: "pii_blocked",
          consultationIndex,
          maxConsultations,
          role: "advisor",
          model: advisorRuntime.model,
          providerId: advisorRuntime.providerId,
          questionSummary: input.question.slice(0, 140),
        })
        return {
          ok: false,
          status: "pii_blocked",
          advice:
            "Advisor call blocked by the PII redaction gate. Remove sensitive tokens or secrets before consulting the advisor.",
        }
      }

      consultationsUsed = consultationIndex
      const startedAt = Date.now()
      const maxOutputTokens = advisorRuntime.maxOutputTokens ?? DEFAULT_ADVISOR_MAX_OUTPUT_TOKENS
      const estimatedInputTokens = estimatePromptTokens(messages)
      const deploymentId = `${advisorRuntime.providerId}::${advisorRuntime.model}`

      try {
        const outcome = await runLedgeredSideCall(
          deps.ledgerGate,
          {
            logicalStepId: `advisor:${consultationIndex}`,
            deploymentId,
            estimatedInputTokens,
            maxOutputTokens,
          },
          async () => {
            deps.abortSignal.throwIfAborted()
            const run = await advisorRuntime.adapter.start({
              sessionId: deps.sessionId,
              model: advisorRuntime.model,
              messages: messages.map((m) => ({ role: m.role, content: m.content ?? "" })),
              modelParams: {
                ...advisorRuntime.modelParams,
                maxOutputTokens,
              },
              ...(deps.ledgerGate?.active ? { maxRetries: 0 } : {}),
              // Zero tools — advisor never mutates files or recurses.
              tools: undefined,
              maxSteps: 1,
              credentials: advisorRuntime.credentials,
              providerId: advisorRuntime.providerId,
              abortSignal: deps.abortSignal,
              streamTextFn: deps.streamTextOverride,
            })
            const drained = await drainSideCallStream(run, {
              withBilling: deps.ledgerGate?.active === true,
              collectUsage: true,
            })
            return {
              value: drained,
              usage: drained.usage,
              providerMetadata:
                "providerMetadata" in drained ? drained.providerMetadata : undefined,
              providerRequestId:
                "providerRequestId" in drained ? (drained.providerRequestId ?? null) : null,
              error: drained.error,
            }
          },
          { isCancelled: () => deps.abortSignal.aborted }
        )

        const durationMs = Date.now() - startedAt
        if (!outcome.sent) {
          // Pre-dispatch refusal or abort never sent a call: do not burn quota.
          consultationsUsed = Math.max(0, consultationsUsed - 1)
          emitCollab({
            event: "advisor_consulted",
            status: "refused",
            consultationIndex,
            maxConsultations,
            role: "advisor",
            model: advisorRuntime.model,
            providerId: advisorRuntime.providerId,
            reason: outcome.refusal.code,
            questionSummary: input.question.slice(0, 140),
            durationMs,
          })
          return {
            ok: false,
            status: "refused",
            reason: outcome.refusal.code,
            advice: `Advisor consultation refused (${outcome.refusal.code}). Continue with your own execution.`,
          }
        }

        const drained = outcome.value
        const rawUsage = rawUsageFromAiSdk(
          drained.usage,
          "providerMetadata" in drained ? drained.providerMetadata : undefined
        )
        observeRoleUsage(advisorUsage, rawUsage)
        const adviceText = typeof drained.value === "string" ? drained.value.trim() : ""

        if (drained.error || !adviceText) {
          const errMsg = drained.error
            ? errorToMessage(drained.error)
            : "Advisor returned empty response"
          emitCollab({
            event: "advisor_consulted",
            status: "error",
            consultationIndex,
            maxConsultations,
            role: "advisor",
            model: advisorRuntime.model,
            providerId: advisorRuntime.providerId,
            reason: errMsg,
            questionSummary: input.question.slice(0, 140),
            usage: rawUsage,
            durationMs,
          })
          return {
            ok: false,
            status: "error",
            advice: `Advisor unavailable (${errMsg}). Continue verifying with your own tools.`,
          }
        }

        emitCollab({
          event: "advisor_consulted",
          status: "ok",
          consultationIndex,
          maxConsultations,
          role: "advisor",
          model: advisorRuntime.model,
          providerId: advisorRuntime.providerId,
          questionSummary: input.question.slice(0, 140),
          usage: rawUsage,
          durationMs,
          roleUsage: {
            executor: { ...executorUsage },
            advisor: { ...advisorUsage },
          },
        })

        return {
          ok: true,
          status: "ok",
          consultationIndex,
          remainingConsultations: maxConsultations - consultationIndex,
          advice: adviceText,
        }
      } catch (error) {
        const durationMs = Date.now() - startedAt
        const status = deps.abortSignal.aborted ? "cancelled" : "error"
        emitCollab({
          event: "advisor_consulted",
          status,
          consultationIndex,
          maxConsultations,
          role: "advisor",
          model: advisorRuntime.model,
          providerId: advisorRuntime.providerId,
          reason: errorToMessage(error),
          questionSummary: input.question.slice(0, 140),
          durationMs,
        })
        return {
          ok: false,
          status,
          advice:
            status === "cancelled"
              ? "Advisor consultation cancelled."
              : `Advisor call failed (${errorToMessage(error)}). Continue with your own evidence.`,
        }
      }
    },
  })

  return {
    toolName: ADVISOR_TOOL_NAME,
    tool: advisorTool,
    getExecutorRuntime: () => executorRuntime,
    getConsultationsUsed: () => consultationsUsed,
    maxConsultations,
    recordExecutorUsage: (usage: RawUsage | null) => {
      observeRoleUsage(executorUsage, usage)
    },
    getRoleUsageSummary: () => ({
      executor: { ...executorUsage },
      advisor: { ...advisorUsage },
    }),
    emitTurnSummary: () => {
      emitCollab({
        event: "turn_summary",
        consultationsUsed,
        maxConsultations,
        roleUsage: {
          executor: { ...executorUsage },
          advisor: { ...advisorUsage },
        },
      })
    },
  }
}

// ── P1-B: Plan-Execute Dual-State Controller (Balanced / Max) ────────────────

export type PlanExecutePhase = "plan" | "execute"

export interface PendingPhaseTransition {
  to: PlanExecutePhase
  reason: "handoff" | "handback_active" | "handback_step_cap"
  brief?: HandoffBrief
  handback?: HandbackPayload
}

export interface PlanExecuteControllerDeps extends ResolveRoleAdapterDeps {
  config: FusionCollaborationConfig
  sdkSessionId: string
  workspaceRoot?: string
  emitEvent: (event: Record<string, unknown>) => void
}

const PLANNER_PHASE_INSTRUCTION = [
  "[Fusion Plan-Execute · Plan Phase (Read-Only)]",
  "You are the strong planner. You have read-only tools ONLY and cannot edit files.",
  "Inspect the codebase to uncover invariants, edge cases, and all write sites.",
  "When ready to implement, call `handoff_to_executor` with:",
  "- `coreRules`: concrete invariants and behavioral rules (include key code snippets when helpful),",
  "- `allowedPaths`: exact files/directories the executor may modify,",
  "- `verificationCriteria`: explicit reproduction & regression test checks,",
  "- `handbackConditions`: conditions requiring the executor to stop and return to you.",
  "If the task is already fully answered or verified without further edits, respond directly to the user.",
].join("\n")

// Strictly static execute-phase system prompt so per-handoff briefs appended as
// user turns never mutate the leading prefix or invalidate the executor's KV cache.
const EXECUTOR_PHASE_INSTRUCTION = [
  "[Fusion Plan-Execute · Execute Phase (Sole Writer)]",
  "You are the sole-writer executor. Follow the latest structured handoff brief in the conversation strictly within `allowedPaths`.",
  "Run the required verification criteria and preserve failure/pass evidence.",
  `If you hit a second write site, an out-of-scope file, an invalidated assumption, or repeated failure, stop writing and call \`${HANDBACK_TOOL_NAME}\`.`,
].join("\n")

function formatHandoffNotice(brief: HandoffBrief): string {
  const toList = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((v) => String(v)) : value ? [String(value)] : []
  const coreRules = toList(brief.coreRules)
  const allowedPaths = toList(brief.allowedPaths)
  const verificationCriteria = toList(brief.verificationCriteria)
  const handbackConditions = toList(brief.handbackConditions)
  return [
    "[Fusion Plan-Execute · Execute Phase (Sole Writer)]",
    "Implement the planner's brief within `allowedPaths`, run the verification criteria, and preserve reproduction & regression evidence.",
    `Core rules:\n${coreRules.map((r, i) => `${i + 1}. ${r}`).join("\n")}`,
    `Allowed paths:\n${allowedPaths.map((p) => `- ${p}`).join("\n")}`,
    `Verification criteria:\n${verificationCriteria.map((v, i) => `${i + 1}. ${v}`).join("\n")}`,
    `Handback conditions:\n${handbackConditions.map((h, i) => `${i + 1}. ${h}`).join("\n")}`,
    ...(brief.keySnippets ? [`Key code guidance:\n${brief.keySnippets}`] : []),
    `If you hit a second write site, out-of-scope file, invalidated assumption, or repeated failure, stop writing and call \`${HANDBACK_TOOL_NAME}\`.`,
  ].join("\n\n")
}

function formatHandbackNotice(
  reason: "handback_active" | "handback_step_cap",
  replanCycle: number,
  maxReplanCycles: number,
  executorSegmentSteps: number,
  handback?: HandbackPayload
): string {
  if (reason === "handback_step_cap") {
    return [
      `[Fusion Plan-Execute · Automatic Review Handback (cycle ${replanCycle}/${maxReplanCycles})]`,
      `The executor reached the segment step limit (${executorSegmentSteps} steps) without completing verification.`,
      "You are back in the read-only Plan phase. Review the diff, tool outputs, and failure evidence above.",
      "Either issue an updated brief via `handoff_to_executor` to correct course, or summarize the blocker and request user approval if scope must expand.",
    ].join("\n\n")
  }
  return [
    `[Fusion Plan-Execute · Active Review Handback (cycle ${replanCycle}/${maxReplanCycles})]`,
    `Reason: ${handback?.reason ?? "Executor requested review"}`,
    `Evidence:\n${handback?.evidence ?? "(see tool outputs above)"}`,
    `Attempted so far:\n${handback?.attemptedSummary ?? "(see history above)"}`,
    ...(handback?.requestedScopeExpansion && handback.requestedScopeExpansion.length > 0
      ? [
          `Requested scope expansion (requires explicit approval before modifying): ${handback.requestedScopeExpansion.join(", ")}`,
        ]
      : []),
    "You are back in the read-only Plan phase. Update the rules/brief via `handoff_to_executor`, or stop and ask the user for scope approval.",
  ].join("\n\n")
}

export function createPlanExecuteController(deps: PlanExecuteControllerDeps) {
  const maxExecutorStepsPerSegment = Math.max(
    1,
    Math.floor(deps.config.maxExecutorStepsPerSegment ?? DEFAULT_MAX_EXECUTOR_STEPS_PER_SEGMENT)
  )
  const maxReplanCycles = Math.max(
    0,
    Math.floor(deps.config.maxReplanCycles ?? DEFAULT_MAX_REPLAN_CYCLES)
  )

  const plannerRuntime = resolveRoleRuntime(deps.config.planner, deps)
  const executorRuntime = resolveRoleRuntime(deps.config.executor, deps)
  const plannerUsage = emptyRoleTotals(plannerRuntime.providerId, plannerRuntime.model)
  const executorUsage = emptyRoleTotals(executorRuntime.providerId, executorRuntime.model)

  let phase: PlanExecutePhase = "plan"
  let activeBrief: HandoffBrief | null = null
  let replanCycles = 0
  let executorSegmentSteps = 0
  let handoffCount = 0
  let pendingTransition: PendingPhaseTransition | null = null
  const canonicalLog: CanonicalLogEntry[] = []
  const settledWriteCallIds = new Set<string>()

  const emitCollab = (payload: Record<string, unknown>) => {
    deps.emitEvent({
      type: "system",
      subtype: "fusion_collab",
      uuid: randomUUID(),
      session_id: deps.sdkSessionId,
      mode: "plan_execute",
      ...payload,
    })
  }

  emitCollab({
    event: "phase_changed",
    phase: "plan",
    activeRole: "planner",
    model: plannerRuntime.model,
    providerId: plannerRuntime.providerId,
    plannerModel: plannerRuntime.model,
    executorModel: executorRuntime.model,
    replanCycles,
    maxReplanCycles,
    maxExecutorStepsPerSegment,
  })

  const handoffTool = tool({
    description:
      "Hand off an approved, actionable implementation brief from the read-only Planner to the sole-writer Executor.",
    inputSchema: z.object({
      coreRules: z.array(z.string().min(1)).min(1).describe("Invariants and concrete rules."),
      allowedPaths: z
        .array(z.string().min(1))
        .min(1)
        .describe("Files or directory prefixes the executor is allowed to modify."),
      verificationCriteria: z
        .array(z.string().min(1))
        .min(1)
        .describe("Explicit reproduction & regression checks required before completion."),
      handbackConditions: z
        .array(z.string().min(1))
        .min(1)
        .describe("Exact triggers for stopping and returning to the planner."),
      keySnippets: z
        .string()
        .optional()
        .describe("Optional key code snippets or pseudocode defining tricky logic."),
    }),
    execute: async (brief) => {
      pendingTransition = { to: "execute", reason: "handoff", brief }
      return {
        ok: true,
        status: "handoff_scheduled",
        nextPhase: "execute",
        allowedPaths: brief.allowedPaths,
      }
    },
  })

  const handbackTool = tool({
    description:
      "Stop executing and return control with concrete evidence to the strong Planner when an assumption breaks, a second write site is found, or out-of-scope files must be edited.",
    inputSchema: z.object({
      reason: z.string().min(1).describe("Why execution is handing back to the planner."),
      evidence: z.string().min(1).describe("Concrete diff, test failure, or code evidence."),
      attemptedSummary: z.string().min(1).describe("Summary of changes attempted so far."),
      requestedScopeExpansion: z
        .array(z.string().min(1))
        .optional()
        .describe("Out-of-scope paths that require planner review and user approval."),
    }),
    execute: async (payload) => {
      if (replanCycles >= maxReplanCycles) {
        return {
          ok: false,
          status: "replan_limit_reached",
          replanCycles,
          maxReplanCycles,
          instruction:
            "Replan cycle limit reached for this turn. Summarize your concrete findings, current workspace state, and remaining blockers directly to the user.",
        }
      }
      pendingTransition = { to: "plan", reason: "handback_active", handback: payload }
      return {
        ok: true,
        status: "handback_scheduled",
        nextPhase: "plan",
        reason: payload.reason,
      }
    },
  })

  const activeRuntime = () => (phase === "plan" ? plannerRuntime : executorRuntime)
  const activeRole = (): "planner" | "executor" => (phase === "plan" ? "planner" : "executor")

  return {
    getPhase: () => phase,
    getActiveRole: activeRole,
    getActiveRuntime: activeRuntime,
    getActiveBrief: () => activeBrief,
    getReplanCycles: () => replanCycles,
    getExecutorSegmentSteps: () => executorSegmentSteps,
    getHandoffCount: () => handoffCount,
    getCanonicalLog: (): readonly CanonicalLogEntry[] => canonicalLog,

    /** Seed initial conversation messages into the canonical append-only log. */
    seedConversation(messages: readonly ConversationMessage[]) {
      canonicalLog.length = 0
      for (const msg of messages) {
        const originRole: CanonicalEntryOrigin["role"] =
          msg.role === "system"
            ? "system"
            : msg.role === "user"
              ? "user"
              : msg.role === "tool"
                ? "tool"
                : "planner"
        canonicalLog.push({ origin: { role: originRole }, message: msg })
      }
    },

    /** Append newly settled messages produced by the currently active role. */
    appendSettledMessages(messages: readonly ConversationMessage[]) {
      const rt = activeRuntime()
      const role = activeRole()
      for (const msg of messages) {
        canonicalLog.push({
          origin:
            msg.role === "assistant"
              ? { role, providerId: rt.providerId, model: rt.model }
              : msg.role === "tool"
                ? { role: "tool", providerId: rt.providerId, model: rt.model }
                : msg.role === "user"
                  ? { role: "user" }
                  : { role: "system" },
          message: msg,
        })
      }
    },

    /** Append an external user/system message (e.g. Stop-hook feedback) into canonicalLog. */
    appendExternalMessage(msg: ConversationMessage) {
      const originRole: CanonicalEntryOrigin["role"] =
        msg.role === "system" ? "system" : msg.role === "tool" ? "tool" : "user"
      canonicalLog.push({ origin: { role: originRole }, message: msg })
    },

    /**
     * Resync `canonicalLog` after compaction or overflow recovery mutates
     * `conversation`, preserving origin metadata for surviving messages while
     * dropping compacted history so overflow retries never resend oversized logs.
     */
    resyncFromConversation(messages: readonly ConversationMessage[]) {
      const existingByRef = new Map<ConversationMessage, CanonicalEntryOrigin>()
      for (const entry of canonicalLog) existingByRef.set(entry.message, entry.origin)
      canonicalLog.length = 0
      for (const msg of messages) {
        const preserved = existingByRef.get(msg)
        if (preserved) {
          canonicalLog.push({ origin: preserved, message: msg })
        } else {
          const originRole: CanonicalEntryOrigin["role"] =
            msg.role === "system"
              ? "system"
              : msg.role === "user"
                ? "user"
                : msg.role === "tool"
                  ? "tool"
                  : activeRole()
          canonicalLog.push({ origin: { role: originRole }, message: msg })
        }
      }
    },

    /** Build the active model's projected messages & role-isolated cache options. */
    projectForActiveLeg(cacheOptimizationEnabled: boolean): ProjectedConversation {
      const rt = activeRuntime()
      const role = activeRole()
      const phaseSystemEntry: CanonicalLogEntry = {
        origin: { role: "system" },
        message: {
          role: "system",
          content: phase === "plan" ? PLANNER_PHASE_INSTRUCTION : EXECUTOR_PHASE_INSTRUCTION,
        },
      }
      // Keep the static phase role instruction immediately after leading static system
      // entries (preserving the static leading prompt prefix for cache reuse across replans!).
      const leadingSystemCount = canonicalLog.findIndex((entry) => entry.message.role !== "system")
      const splitAt = leadingSystemCount === -1 ? canonicalLog.length : leadingSystemCount
      const combined = [
        ...canonicalLog.slice(0, splitAt),
        phaseSystemEntry,
        ...canonicalLog.slice(splitAt),
      ]
      return projectConversationForModel(combined, {
        providerId: rt.providerId,
        model: rt.model,
        protocol: rt.protocol,
        role,
        sessionId: deps.sessionId,
        cacheOptimizationEnabled,
      })
    },

    /** Return the active phase's strictly enforced tool map (read-only Plan vs sole-writer Execute). */
    toolsForActivePhase(sessionTools: Record<string, unknown>): Record<string, unknown> {
      if (phase === "plan") {
        return {
          ...filterReadOnlyToolsForPlanner(sessionTools),
          [HANDOFF_TOOL_NAME]: handoffTool,
        }
      }
      return {
        ...wrapExecutorToolsWithScopeGuard(
          sessionTools,
          () => activeBrief?.allowedPaths ?? [],
          settledWriteCallIds,
          deps.workspaceRoot
        ),
        [HANDBACK_TOOL_NAME]: handbackTool,
      }
    },

    /** Record settled usage against the active role (`planner` vs `executor`). */
    recordActiveRoleUsage(usage: RawUsage | null, stepsCharged: number) {
      if (phase === "plan") {
        observeRoleUsage(plannerUsage, usage)
      } else {
        observeRoleUsage(executorUsage, usage)
        executorSegmentSteps += Math.max(1, stepsCharged)
      }
    },

    /**
     * Evaluate safe between-leg transitions AFTER tool results have settled and
     * ledger attempts have been reported. Returns `{ switched: true }` when the
     * outer agent loop should immediately continue into the new phase's leg.
     */
    settleBetweenLegs(legBusy: boolean): {
      switched: boolean
      nextPhase: PlanExecutePhase
      reason?: PendingPhaseTransition["reason"]
    } {
      // 1. Explicit tool-requested transition (`handoff_to_executor` or `handback_to_planner`).
      if (pendingTransition) {
        const tr = pendingTransition
        pendingTransition = null

        if (tr.to === "execute" && tr.brief) {
          phase = "execute"
          activeBrief = tr.brief
          executorSegmentSteps = 0
          handoffCount += 1
          canonicalLog.push({
            origin: { role: "user" },
            message: { role: "user", content: formatHandoffNotice(tr.brief) },
          })
          emitCollab({
            event: "phase_changed",
            phase: "execute",
            reason: "handoff",
            activeRole: "executor",
            model: executorRuntime.model,
            providerId: executorRuntime.providerId,
            handoffCount,
            allowedPaths: tr.brief.allowedPaths,
            roleUsage: {
              planner: { ...plannerUsage },
              executor: { ...executorUsage },
            },
          })
          return { switched: true, nextPhase: "execute", reason: "handoff" }
        }

        if (tr.to === "plan") {
          if (replanCycles >= maxReplanCycles) {
            return { switched: false, nextPhase: phase }
          }
          replanCycles += 1
          const notice = formatHandbackNotice(
            "handback_active",
            replanCycles,
            maxReplanCycles,
            executorSegmentSteps,
            tr.handback
          )
          phase = "plan"
          executorSegmentSteps = 0
          canonicalLog.push({
            origin: { role: "user" },
            message: { role: "user", content: notice },
          })
          emitCollab({
            event: "phase_changed",
            phase: "plan",
            reason: "handback_active",
            activeRole: "planner",
            model: plannerRuntime.model,
            providerId: plannerRuntime.providerId,
            replanCycles,
            maxReplanCycles,
            handbackReason: tr.handback?.reason,
            requestedScopeExpansion: tr.handback?.requestedScopeExpansion,
            roleUsage: {
              planner: { ...plannerUsage },
              executor: { ...executorUsage },
            },
          })
          return { switched: true, nextPhase: "plan", reason: "handback_active" }
        }
      }

      // 2. Hard step-cap handback: executor ran out of segment steps while still busy.
      if (
        phase === "execute" &&
        legBusy &&
        executorSegmentSteps >= maxExecutorStepsPerSegment &&
        replanCycles < maxReplanCycles
      ) {
        replanCycles += 1
        const stepsUsedInSegment = executorSegmentSteps
        phase = "plan"
        executorSegmentSteps = 0
        const notice = formatHandbackNotice(
          "handback_step_cap",
          replanCycles,
          maxReplanCycles,
          stepsUsedInSegment
        )
        canonicalLog.push({
          origin: { role: "user" },
          message: { role: "user", content: notice },
        })
        emitCollab({
          event: "phase_changed",
          phase: "plan",
          reason: "handback_step_cap",
          activeRole: "planner",
          model: plannerRuntime.model,
          providerId: plannerRuntime.providerId,
          replanCycles,
          maxReplanCycles,
          executorSegmentSteps: stepsUsedInSegment,
          roleUsage: {
            planner: { ...plannerUsage },
            executor: { ...executorUsage },
          },
        })
        return { switched: true, nextPhase: "plan", reason: "handback_step_cap" }
      }

      return { switched: false, nextPhase: phase }
    },

    getRoleUsageSummary: () => ({
      planner: { ...plannerUsage },
      executor: { ...executorUsage },
    }),

    emitTurnSummary: () => {
      emitCollab({
        event: "turn_summary",
        phase,
        handoffCount,
        replanCycles,
        maxReplanCycles,
        roleUsage: {
          planner: { ...plannerUsage },
          executor: { ...executorUsage },
        },
      })
    },
  }
}
