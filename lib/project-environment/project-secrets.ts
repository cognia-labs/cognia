/**
 * Target-Host project secret management, preflight status, and `.env` import
 * helpers (F3, F4, F21).
 *
 * Secret values are write-only from this device to the execution Host
 * (`project_environment_secret_set`); list and preflight return metadata and
 * value-free revision hashes only. Never stores secret values in Dexie.
 */

import { isTauri, transport } from "@/lib/tauri"

import type { EnvironmentHostRoute } from "./host-route"

export type ProjectSecretStatus =
  "bound" | "missing" | "unauthorized" | "invalid_ref" | "store_locked"

export interface ProjectSecretPreflightItem {
  keyringRef: string
  status: ProjectSecretStatus
  revision?: string
}

export interface ProjectSecretEntry {
  name: string
  revision: string
  setAt?: number
  setBy?: { deviceId: string; label?: string }
  authorizedWorkspaces: string[]
}

type SecretTransport = Pick<typeof transport, "call">

function resolveTransport(route?: EnvironmentHostRoute): SecretTransport {
  if (route) {
    route.assertCurrent()
    return route.transport
  }
  return transport
}

async function callSecretCommand<T>(
  command: string,
  args: Record<string, unknown>,
  route?: EnvironmentHostRoute
): Promise<T> {
  if (route) {
    route.assertCurrent()
    return route.transport.call<T>(command, args)
  }
  if (isTauri()) {
    return transport.call<T>(command, args)
  }
  throw new Error("Project secrets require the Cognia desktop or paired Host runtime.")
}

/** Value-free listing of project secrets stored on the target Host (F3). */
export function listProjectSecrets(route?: EnvironmentHostRoute): Promise<ProjectSecretEntry[]> {
  return callSecretCommand<ProjectSecretEntry[]>("project_environment_secret_list", {}, route)
}

/** Value-free preflight status and revision check for a workspace (F3, F21). */
export async function preflightProjectSecrets(
  cwd: string,
  refs: readonly string[],
  route?: EnvironmentHostRoute
): Promise<ProjectSecretPreflightItem[]> {
  if (refs.length === 0) return []
  const tx = resolveTransport(route)
  const items = await tx.call<ProjectSecretPreflightItem[]>(
    "project_environment_secret_preflight",
    { cwd, refs: [...refs] }
  )
  return Array.isArray(items) ? items : []
}

/** Create or rotate a project secret on the target Host and grant `cwd` (F3, F4). */
export function setProjectSecret(
  input: { name: string; value: string; cwd?: string },
  route?: EnvironmentHostRoute
): Promise<ProjectSecretEntry> {
  return callSecretCommand<ProjectSecretEntry>(
    "project_environment_secret_set",
    {
      name: input.name,
      value: input.value,
      ...(input.cwd ? { cwd: input.cwd } : { cwd: null }),
    },
    route
  )
}

/** Authorize `cwd` to use an existing project secret on the target Host (F3, F4). */
export function grantProjectSecret(
  input: { name: string; cwd: string },
  route?: EnvironmentHostRoute
): Promise<ProjectSecretEntry> {
  return callSecretCommand<ProjectSecretEntry>(
    "project_environment_secret_grant",
    { name: input.name, cwd: input.cwd },
    route
  )
}

/** Delete a project secret from the target Host (F3). */
export function deleteProjectSecret(name: string, route?: EnvironmentHostRoute): Promise<boolean> {
  return callSecretCommand<boolean>("project_environment_secret_delete", { name }, route)
}

const VALID_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const SECRET_NAME_HINT =
  /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_?KEY|CREDENTIAL|AUTH|DSN|ACCESS_KEY|CLIENT_SECRET)(?:$|_)|(?:DATABASE|REDIS|MONGO|POSTGRES)_URL$/i

/** Heuristic to warn when a plain variable name likely holds a credential (F3). */
export function looksLikeSecretVariableName(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed) return false
  return SECRET_NAME_HINT.test(trimmed)
}

/** Derive a safe default project secret reference name from an env variable name. */
export function defaultSecretRefForVariable(variable: string): string {
  const normalized = variable
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "_")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.\.+/g, "_")
  return normalized.slice(0, 128) || "secret"
}

export interface DotEnvEntry {
  line: number
  variable: string
  value: string
  looksSecret: boolean
  validName: boolean
}

export interface ParsedDotEnv {
  entries: DotEnvEntry[]
  invalidLines: number[]
  skippedComments: number
}

function unquoteDotEnvValue(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1)
  }
  const inlineComment = trimmed.indexOf(" #")
  return (inlineComment === -1 ? trimmed : trimmed.slice(0, inlineComment)).trim()
}

/**
 * Parse a `.env` text snippet for preview-before-import (F3). Classifies each
 * entry as secret-like vs plain and reports malformed lines without throwing.
 */
export function parseDotEnv(text: string): ParsedDotEnv {
  const entries: DotEnvEntry[] = []
  const invalidLines: number[] = []
  let skippedComments = 0
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const lineNo = index + 1
    const raw = lines[index]!.trim()
    if (!raw || raw.startsWith("#")) {
      if (raw.startsWith("#")) skippedComments += 1
      continue
    }
    const body = raw.startsWith("export ") ? raw.slice("export ".length).trim() : raw
    const eq = body.indexOf("=")
    if (eq <= 0) {
      invalidLines.push(lineNo)
      continue
    }
    const variable = body.slice(0, eq).trim()
    const value = unquoteDotEnvValue(body.slice(eq + 1))
    const validName = VALID_ENV_NAME.test(variable)
    if (!validName) {
      invalidLines.push(lineNo)
      continue
    }
    entries.push({
      line: lineNo,
      variable,
      value,
      looksSecret: looksLikeSecretVariableName(variable),
      validName,
    })
  }
  return { entries, invalidLines, skippedComments }
}
