/**
 * Who the `files` command speaks to team files as, and where (ADR-0262).
 *
 * Two ways in:
 *
 * - **An access token** (`--token-file`, else `COGNIA_TEAM_FILES_TOKEN`): for
 *   CI and Runners. It is bound to one workspace, which the server names when
 *   asked (`tokenSelf`), so a pipeline needs only the server, the org and the
 *   token.
 * - **A person**: the local account's Logto sign-in (`cognia-agent logto
 *   login`, `--device` on a machine with no browser), exchanged for the
 *   collaboration server's grant by `CollabClient`. The account is the one
 *   `--account` / `COGNIA_LOCAL_ACCOUNT_ID` / the default names, acting only
 *   for the person it is bound to.
 *
 * The server and org are the collaboration endpoint every CLI read uses:
 * `--server` / `--org`, else `COGNIA_COLLAB_URL` / `COGNIA_COLLAB_ORG_ID`,
 * else `collab` in the user config.
 */

import fs from "node:fs"
import path from "node:path"

import { CollabClient, CollabError } from "@/lib/collab/client"
import {
  TeamFilesClient,
  grantTransport,
  retryingTransport,
  tokenTransport,
  TEAM_FILES_TOKEN_PREFIX,
} from "@/lib/team-files/client"
import { teamFilesErrorFrom } from "@/lib/team-files/errors"
import type { TeamWorkspaceCandidate } from "@/lib/team-files/location"
import type { TeamFileTokenSelf } from "@/types/team-files"

import { stringFlag, type ParsedArgs } from "../cli/args"
import { userConfigPath } from "../config/load"
import { accountSignInDir, resolveLocalAccount } from "../config/local-account"
import { freshSessionFor, readBoundPerson, type LogtoSessionFs } from "../config/logto-session"
import { collabCliSchema } from "../config/schema"

export interface TeamFilesConnection {
  /** Every request retried through transient failures. */
  client: TeamFilesClient
  /** The same, unretried: uploads and downloads retry each request themselves. */
  transfers: TeamFilesClient
  orgId: string
  serverUrl: string
  mode: "person" | "token"
  /** The local account a person connection acts for. */
  localAccountId?: string
  /** What the token is for: its one workspace and what it may do today. */
  tokenSelf(): Promise<TeamFileTokenSelf>
  /** The workspaces a `team:` reference may name. */
  workspaces(): Promise<TeamWorkspaceCandidate[]>
}

export type TeamFilesConnectionProblem =
  /** No collaboration server named anywhere. */
  | { kind: "no-server" }
  /** A server but no org. */
  | { kind: "no-org" }
  /** The config file's `collab` is malformed, or a flag is. */
  | { kind: "bad-config"; detail: string }
  /** `--token-file` cannot be read, or what it holds is not a token. */
  | { kind: "bad-token"; detail: string }
  /** No person bound to the account, or no session for them now. */
  | { kind: "not-signed-in"; localAccountId: string }
  /** `--account` (or its env) names no valid account. */
  | { kind: "bad-account"; detail: string }

export type TeamFilesConnectionResult =
  { ok: true; connection: TeamFilesConnection } | { ok: false; problem: TeamFilesConnectionProblem }

export interface TeamFilesConnectionDeps {
  env: Record<string, string | undefined>
  home: string
  fetchImpl?: typeof fetch
  sessionFs?: LogtoSessionFs
  readFile?: (file: string) => string | null
  /** Backoff base for transient failures; tests pass 0. */
  retryDelayMs?: number
}

function readIfPresent(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
}

function endpoint(
  args: ParsedArgs,
  deps: TeamFilesConnectionDeps
): { url: string; orgId: string } | TeamFilesConnectionProblem {
  const read = deps.readFile ?? readIfPresent
  let fromFile: { url?: string; orgId?: string } = {}
  const raw = read(userConfigPath(deps.home))
  if (raw) {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      return { kind: "bad-config", detail: `${userConfigPath(deps.home)}: ${String(error)}` }
    }
    const collab = (parsed as { collab?: unknown } | null)?.collab
    if (collab !== undefined) {
      const checked = collabCliSchema.safeParse(collab)
      if (!checked.success) {
        return {
          kind: "bad-config",
          detail: `${userConfigPath(deps.home)} collab: ${checked.error.issues
            .map((issue) => `${issue.path.join(".") || "collab"} ${issue.message}`)
            .join("; ")}`,
        }
      }
      fromFile = checked.data
    }
  }
  const url =
    stringFlag(args, "server")?.trim() || deps.env.COGNIA_COLLAB_URL?.trim() || fromFile.url
  const orgId =
    stringFlag(args, "org")?.trim() || deps.env.COGNIA_COLLAB_ORG_ID?.trim() || fromFile.orgId
  if (!url) return { kind: "no-server" }
  if (!orgId) return { kind: "no-org" }
  const checked = collabCliSchema.safeParse({ url, orgId })
  if (!checked.success) {
    return {
      kind: "bad-config",
      detail: checked.error.issues
        .map((issue) => `${issue.path.join(".")} ${issue.message}`)
        .join("; "),
    }
  }
  return checked.data
}

function accessToken(
  args: ParsedArgs,
  deps: TeamFilesConnectionDeps
): { token?: string } | TeamFilesConnectionProblem {
  const file = stringFlag(args, "token-file")
  if (file) {
    const raw = (deps.readFile ?? readIfPresent)(path.resolve(file))
    if (raw === null) return { kind: "bad-token", detail: `cannot read ${file}` }
    const token = raw.trim()
    if (!token.startsWith(TEAM_FILES_TOKEN_PREFIX)) {
      return {
        kind: "bad-token",
        detail: `${file} does not hold a team-files token (${TEAM_FILES_TOKEN_PREFIX}…)`,
      }
    }
    return { token }
  }
  const fromEnv = deps.env.COGNIA_TEAM_FILES_TOKEN?.trim()
  if (fromEnv && !fromEnv.startsWith(TEAM_FILES_TOKEN_PREFIX)) {
    return {
      kind: "bad-token",
      detail: `COGNIA_TEAM_FILES_TOKEN does not hold a team-files token (${TEAM_FILES_TOKEN_PREFIX}…)`,
    }
  }
  return fromEnv ? { token: fromEnv } : {}
}

/** Resolve the server, the org and the credential the `files` command uses. */
export async function connectTeamFiles(
  args: ParsedArgs,
  deps: TeamFilesConnectionDeps
): Promise<TeamFilesConnectionResult> {
  const where = endpoint(args, deps)
  if ("kind" in where) return { ok: false, problem: where }
  const credential = accessToken(args, deps)
  if ("kind" in credential) return { ok: false, problem: credential }
  const fetchImpl = deps.fetchImpl ?? fetch
  const retry = deps.retryDelayMs === undefined ? {} : { retryDelayMs: deps.retryDelayMs }

  if (credential.token) {
    const raw = tokenTransport({ baseUrl: where.url, token: credential.token, fetchImpl })
    const client = new TeamFilesClient({
      transport: retryingTransport(raw, retry),
      orgId: where.orgId,
    })
    let self: Promise<TeamFileTokenSelf> | undefined
    const tokenSelf = () => {
      self ??= client.tokenSelf()
      return self
    }
    return {
      ok: true,
      connection: {
        client,
        transfers: new TeamFilesClient({ transport: raw, orgId: where.orgId }),
        orgId: where.orgId,
        serverUrl: client.transport.baseUrl,
        mode: "token",
        tokenSelf,
        workspaces: async () => {
          const known = await tokenSelf()
          return [{ id: known.token.workspaceId, name: known.workspaceName }]
        },
      },
    }
  }

  const resolved = resolveLocalAccount(args, deps.env)
  if (!resolved.ok) return { ok: false, problem: { kind: "bad-account", detail: resolved.error } }
  const localAccountId = resolved.account.id
  const dir = accountSignInDir(deps.home, localAccountId)
  let person: ReturnType<typeof readBoundPerson>
  try {
    person = readBoundPerson(dir, deps.sessionFs)
  } catch (error) {
    return { ok: false, problem: { kind: "bad-account", detail: (error as Error).message } }
  }
  const sessionDeps = {
    ...(deps.sessionFs ? { sessionFs: deps.sessionFs } : {}),
    fetchImpl,
  }
  if (!person || !(await freshSessionFor(dir, person, sessionDeps))) {
    return { ok: false, problem: { kind: "not-signed-in", localAccountId } }
  }
  const bound = person
  const collab = new CollabClient({
    baseUrl: where.url,
    accessToken: async () => (await freshSessionFor(dir, bound, sessionDeps))?.accessToken ?? null,
    fetchImpl,
  })
  const raw = grantTransport(collab, where.orgId, where.url)
  const client = new TeamFilesClient({
    transport: retryingTransport(raw, retry),
    orgId: where.orgId,
  })
  return {
    ok: true,
    connection: {
      client,
      transfers: new TeamFilesClient({ transport: raw, orgId: where.orgId }),
      orgId: where.orgId,
      serverUrl: client.transport.baseUrl,
      mode: "person",
      localAccountId,
      tokenSelf: () => client.tokenSelf(),
      workspaces: async () => {
        try {
          return (await collab.listWorkspaces(where.orgId)).map((workspace) => ({
            id: workspace.id,
            name: workspace.name,
          }))
        } catch (error) {
          // The same refusal the team-files routes would give, in their terms.
          if (!(error instanceof CollabError)) throw error
          throw await teamFilesErrorFrom(
            new Response(
              JSON.stringify({
                error: error.message,
                ...(error.reason ? { reason: error.reason } : {}),
              }),
              { status: error.status }
            )
          )
        }
      },
    },
  }
}
