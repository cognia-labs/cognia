/**
 * Target-Host project secret management, preflight status, and `.env` import
 * helpers (F3, F4, F21).
 *
 * Secret values are write-only from this device to the execution Host
 * (`project_environment_secret_set`); list and preflight return metadata and
 * value-free revision hashes only. Never stores secret values in Dexie.
 */

import { hasHostRuntime } from "@/lib/platform/capabilities"
import { isTauri, transport } from "@/lib/tauri"
import { issueHostAdminLease, type HostAdminLease } from "@/lib/tauri/admin-lease"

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

/** Interactive write commands requiring a Host admin lease on remote device planes (F3, F4). */
export const PROJECT_SECRET_LEASE_OPERATIONS = [
  "project_environment_secret_set",
  "project_environment_secret_grant",
  "project_environment_secret_delete",
] as const

const PROJECT_SECRET_LEASE_TTL_SECONDS = 10 * 60

function resolveSecretTransport(route?: EnvironmentHostRoute): Pick<typeof transport, "call"> {
  if (route) {
    route.assertCurrent()
    return route.transport
  }
  if (isTauri() || hasHostRuntime()) {
    return transport
  }
  throw new Error("Project secrets require the Cognia desktop or paired Host runtime.")
}

async function callSecretCommand<T>(
  command: string,
  args: Record<string, unknown>,
  route?: EnvironmentHostRoute
): Promise<T> {
  return resolveSecretTransport(route).call<T>(command, args)
}

/**
 * Request an admin lease covering project-secret writes on a remote Host
 * (F3, F4). Reuses the shared `issueHostAdminLease` flow; local Tauri commands
 * do not need a lease.
 */
export async function requestProjectSecretsLease(
  route?: EnvironmentHostRoute
): Promise<HostAdminLease> {
  return issueHostAdminLease(
    [...PROJECT_SECRET_LEASE_OPERATIONS],
    PROJECT_SECRET_LEASE_TTL_SECONDS,
    resolveSecretTransport(route)
  )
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
  const items = await callSecretCommand<ProjectSecretPreflightItem[]>(
    "project_environment_secret_preflight",
    { cwd, refs: [...refs] },
    route
  )
  return Array.isArray(items) ? items : []
}

/** Create or rotate a project secret on the target Host and grant `cwd` (F3, F4). */
export function setProjectSecret(
  input: { name: string; value: string; cwd?: string; adminLease?: string },
  route?: EnvironmentHostRoute
): Promise<ProjectSecretEntry> {
  return callSecretCommand<ProjectSecretEntry>(
    "project_environment_secret_set",
    {
      name: input.name,
      value: input.value,
      ...(input.cwd ? { cwd: input.cwd } : { cwd: null }),
      ...(input.adminLease ? { adminLease: input.adminLease } : {}),
    },
    route
  )
}

/** Authorize `cwd` to use an existing project secret on the target Host (F3, F4). */
export function grantProjectSecret(
  input: { name: string; cwd: string; adminLease?: string },
  route?: EnvironmentHostRoute
): Promise<ProjectSecretEntry> {
  return callSecretCommand<ProjectSecretEntry>(
    "project_environment_secret_grant",
    {
      name: input.name,
      cwd: input.cwd,
      ...(input.adminLease ? { adminLease: input.adminLease } : {}),
    },
    route
  )
}

/** Delete a project secret from the target Host (F3). */
export function deleteProjectSecret(
  name: string,
  route?: EnvironmentHostRoute,
  adminLease?: string
): Promise<boolean> {
  return callSecretCommand<boolean>(
    "project_environment_secret_delete",
    { name, ...(adminLease ? { adminLease } : {}) },
    route
  )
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
