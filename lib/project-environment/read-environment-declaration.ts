/**
 * Finding a repository's runtime-environment declaration (ADR-0182).
 *
 * An environment that names a Dev Container gets that file or none (ADR-0281
 * §12). For every other one the order is, first match wins:
 *
 * 1. The `environment` block of `.cognia/workspace.json` — inline, or a
 *    pointer to a devcontainer file (which the block may extend with egress
 *    domains).
 * 2. `.devcontainer/devcontainer.json`, then `.devcontainer.json`.
 *
 * A workspace.json that fails to parse is reported as the verdict rather than
 * skipped past: if the file meant to declare an environment, falling through
 * to a devcontainer would run something the repository did not choose.
 *
 * # Trust
 *
 * An untrusted checkout (ADR-0147) is not read at all — neither file. The
 * declaration's own approval is separate from the workspace.json approval:
 * approving setup scripts does not approve an image, and vice versa, so an
 * `unapproved` workspace.json still yields its environment declaration for
 * the environment approval to judge.
 */

import {
  parseDevcontainer,
  DEVCONTAINER_CANDIDATE_PATHS,
  DEVCONTAINER_MAX_BYTES,
} from "./devcontainer"
import type { ProjectRuntimeSelection } from "@cognia/plugin-contract/types/project-environment"

import {
  environmentDeclarationDigest,
  WORKSPACE_CONFIG_DECLARATION_PATH,
  type DeclarationNotice,
  type DeclarationProblem,
  type EnvironmentDeclaration,
} from "./environment-declaration"
import type { WorkspaceConfigVerdict } from "./workspace-config-trust"

export type EnvironmentDeclarationVerdict =
  /** Neither file declares an environment. */
  | { kind: "absent" }
  /** The workspace is not trusted; nothing was read. */
  | { kind: "restricted" }
  /** The environment names a Dev Container that this checkout does not have. */
  | { kind: "missing"; path: string }
  /** A declaring file exists and does not parse. */
  | { kind: "invalid"; path: string; problems: DeclarationProblem[]; notices: DeclarationNotice[] }
  | {
      kind: "declared"
      declaration: EnvironmentDeclaration
      /** `environmentDeclarationDigest` — what an approval is keyed on. */
      digest: string
      notices: DeclarationNotice[]
    }

export interface ReadEnvironmentDeclarationInput {
  /** The run's execution root — the branch the run is actually on. */
  root: string | null | undefined
  /** `evaluateWorkspaceConfig`'s verdict for the same root. */
  workspaceConfig: WorkspaceConfigVerdict
  /** Whether the workspace trust gate restricts this checkout. */
  restricted: boolean
  /** The image the environment chose (`ProjectRuntimeSelection.source`). */
  source: ProjectRuntimeSelection["source"]
}

export interface ReadEnvironmentDeclarationDeps {
  readFile: (root: string, relPath: string, maxBytes: number) => Promise<string>
}

const NOT_FOUND = /not found|no such file|does not exist|ENOENT/i

export async function readEnvironmentDeclaration(
  input: ReadEnvironmentDeclarationInput,
  deps: ReadEnvironmentDeclarationDeps
): Promise<EnvironmentDeclarationVerdict> {
  const root = input.root?.trim()
  const { source, workspaceConfig: verdict } = input
  if (!root) {
    return source.kind === "devcontainer"
      ? { kind: "missing", path: source.path }
      : { kind: "absent" }
  }
  if (input.restricted || verdict.kind === "restricted") return { kind: "restricted" }

  const block =
    verdict.kind === "approved" || verdict.kind === "unapproved"
      ? verdict.config.environment
      : undefined
  if (source.kind === "devcontainer") {
    const text = await readOptional(deps, root, source.path)
    if (text === null) return { kind: "missing", path: source.path }
    // The domains workspace.json adds are for the file it names, whoever chose it.
    return devcontainer(
      text,
      source.path,
      block?.kind === "devcontainer" && block.path === source.path ? block.egressDomains : []
    )
  }

  if (verdict.kind === "invalid") {
    // Only an environment problem makes the environment invalid; a broken
    // `setup` block says nothing about which image the repository wants.
    if (verdict.field === "environment" || verdict.field.startsWith("environment.")) {
      return {
        kind: "invalid",
        path: WORKSPACE_CONFIG_DECLARATION_PATH,
        problems: verdict.problems ?? [{ code: "declaration_not_object", field: verdict.field }],
        notices: [],
      }
    }
  }

  if (block?.kind === "inline") {
    return declared(block.declaration, [])
  }
  if (block?.kind === "devcontainer") {
    const text = await readOptional(deps, root, block.path)
    if (text === null) {
      return {
        kind: "invalid",
        path: WORKSPACE_CONFIG_DECLARATION_PATH,
        problems: [
          {
            code: "declaration_path_invalid",
            field: "environment.devcontainer",
            detail: { reason: "missing" },
          },
        ],
        notices: [],
      }
    }
    return devcontainer(text, block.path, block.egressDomains)
  }

  for (const path of DEVCONTAINER_CANDIDATE_PATHS) {
    const text = await readOptional(deps, root, path)
    if (text !== null) return devcontainer(text, path, [])
  }
  return { kind: "absent" }
}

async function devcontainer(
  text: string,
  path: string,
  egressDomains: string[]
): Promise<EnvironmentDeclarationVerdict> {
  const parsed = parseDevcontainer(text, path)
  return parsed.ok
    ? declared({ ...parsed.declaration, egressDomains }, parsed.notices)
    : { kind: "invalid", path, problems: parsed.problems, notices: parsed.notices }
}

async function declared(
  declaration: EnvironmentDeclaration,
  notices: DeclarationNotice[]
): Promise<EnvironmentDeclarationVerdict> {
  return {
    kind: "declared",
    declaration,
    digest: await environmentDeclarationDigest(declaration),
    notices,
  }
}

/** The file's text, `null` when it does not exist. Any other read failure propagates. */
async function readOptional(
  deps: ReadEnvironmentDeclarationDeps,
  root: string,
  path: string
): Promise<string | null> {
  try {
    // One byte over the limit so the parser, not the reader, reports "too large".
    return await deps.readFile(root, path, DEVCONTAINER_MAX_BYTES + 1)
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    if (NOT_FOUND.test(message)) return null
    throw cause
  }
}
