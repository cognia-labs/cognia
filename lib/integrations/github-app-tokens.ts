/**
 * The short-lived tokens a GitHub App's requests go out with (ADR-0287).
 *
 * Each names the repository and the permissions of the request it is for, and
 * is kept for the next request that needs the same. They stay in memory: a
 * token lives an hour, and the private key makes another one.
 */
import type { AuthConnectionRow } from "@/lib/db/auth-connections"
import { GithubPausedError, githubRetryAt, type GithubLimitAnswer } from "@/lib/github/rate-limit"
import {
  ConnectionKeyUnavailable,
  type ConnectionKeyTarget,
} from "@/lib/plugin/auth/connection-keys"
import {
  getConnectionManager,
  type ConnectionKeyExchange,
  type ConnectionKeyUse,
} from "@/lib/plugin/auth/connection-manager"
import { githubAppIdOf } from "./github-account"
import {
  askGithubAsApp,
  githubAppFailure,
  GithubAppError,
  readGithubInstallation,
  type GithubApp,
  type GithubAppDeps,
  type GithubInstallation,
} from "./github-app-client"
import {
  acceptedGithubPermissions,
  githubPermissionList,
  grantedGithubNeed,
  missingGithubPermissions,
  type GithubNeed,
} from "./github-app-permissions"
import { githubHostOfConnection } from "./github-connection"

const TOKEN_LIFE_MS = 60 * 60_000
/** A token must outlast the request it is for, a clone included. */
const REFRESH_BEFORE_MS = 5 * 60_000
/** What the owner allowed can change at any time; GitHub's refusals tell sooner. */
const INSTALLATION_FRESH_MS = 60 * 60_000
/** After a refusal it is asked again, but not for each of many refusals. */
const REFUSAL_FRESH_MS = 60_000
/** GitHub's servers do not all know a new token at once. */
const SETTLING_MS = 5_000
const SETTLING_WAIT_MS = 1_000

/** The installation exists no more, or its owner suspended it. Nothing was sent. */
export class GithubInstallationUnavailable extends ConnectionKeyUnavailable {
  constructor(
    readonly installation: "revoked" | "suspended",
    target: ConnectionKeyTarget
  ) {
    super("no-key-for-owner", target)
    this.name = "GithubInstallationUnavailable"
    this.message =
      installation === "revoked"
        ? "The GitHub App is no longer installed there"
        : "The GitHub App's installation is suspended"
  }
}

/** A write to a repository the App was not installed for. Nothing was sent. */
export class GithubRepositoryNotInstalled extends ConnectionKeyUnavailable {
  constructor(target: ConnectionKeyTarget) {
    super("no-key-for-owner", target)
    this.name = "GithubRepositoryNotInstalled"
    this.message = `The GitHub App is not installed for "${target.need?.repository ?? target.owner}"`
  }
}

interface IssuedToken {
  accessToken: string
  expiresAt: string
  at: number
}

interface TokenUse {
  /** The key it was made with. */
  source: string
  id: string
  at: number
  /** What {@link tokens} holds while this token is the current one. */
  making: Promise<IssuedToken>
}

const installations = new Map<string, { at: number; asked: Promise<GithubInstallation> }>()
const tokens = new Map<string, Promise<IssuedToken>>()
/** What a token was issued for, to know what to do when GitHub refuses it. */
const uses = new Map<string, TokenUse>()
/** Repositories GitHub said the installation does not cover, and when. Only reads go by it. */
const outside = new Map<string, number>()

export function __resetGithubAppTokensForTesting(): void {
  for (const known of [installations, tokens, uses, outside]) known.clear()
}

const sourceOf = (ref: string, key: ConnectionKeyUse) => `${ref} ${key.id} ${key.revision} `

/** Something about the installation changed: what it was given and what it holds is asked again. */
export function forgetGithubInstallation(ref: string): void {
  for (const known of [installations, tokens, outside])
    for (const id of known.keys()) if (id.startsWith(`${ref} `)) known.delete(id)
}

/** A token at hand may still be used while GitHub asks to wait; none may be asked for. */
function assertMayAsk({ pausedUntil }: AuthConnectionRow, now: number): void {
  if (pausedUntil !== undefined && pausedUntil > now) throw new GithubPausedError(pausedUntil, now)
}

function installationOf(
  app: GithubApp,
  row: AuthConnectionRow,
  source: string,
  deps: GithubAppExchangeDeps,
  now: number
): Promise<GithubInstallation> {
  const known = installations.get(source)
  if (known && now - known.at < INSTALLATION_FRESH_MS) return known.asked
  assertMayAsk(row, now)
  const ask = async () => {
    const found = await readGithubInstallation(app, row.principalId, deps)
    await deps.onInstallation(row.id, found)
    return found
  }
  const entry = { at: now, asked: ask() }
  installations.set(source, entry)
  entry.asked.then(
    ({ suspended }) => suspended && forget(),
    () => forget()
  )
  // A failure is not an answer, and a suspension may end any time.
  const forget = () => {
    if (installations.get(source) === entry) installations.delete(source)
  }
  return entry.asked
}

const outsideId = (source: string, name: string) => `${source}${name.toLowerCase()}`

interface Wanted {
  repositories?: [string]
  permissions: Record<string, string>
}

/** The least that serves the request, out of what the installation has. */
function wantedFor(target: ConnectionKeyTarget, installation: GithubInstallation): Wanted {
  const repository = target.need?.repository?.split("/")
  const owner = repository?.[0] ?? target.owner
  if (owner && owner.toLowerCase() !== installation.owner.toLowerCase()) {
    if (target.access === "write") throw new GithubRepositoryNotInstalled(target)
    // Somebody else's repository can only be read as far as it is public.
    return { permissions: { metadata: "read" } }
  }
  return {
    ...(repository?.[1] ? { repositories: [repository[1]] } : {}),
    permissions: grantedGithubNeed(
      target.need?.permissions,
      installation.permissions,
      target.access
    ),
  }
}

/** A token that ran out is never asked for again under its own name. */
function forgetExpired(now: number): void {
  for (const [token, { id, at, making }] of uses)
    if (now - at > TOKEN_LIFE_MS) {
      uses.delete(token)
      if (tokens.get(id) === making) tokens.delete(id)
    }
}

async function issue(
  app: GithubApp,
  installationId: string,
  wanted: Wanted,
  deps: GithubAppDeps,
  now: () => number
): Promise<IssuedToken> {
  const answer = await askGithubAsApp<{ token?: unknown; expires_at?: unknown } | null>(
    app,
    `/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
    { method: "POST", body: wanted },
    deps
  )
  const { token, expires_at } = answer.data ?? {}
  if (answer.status !== 201 || typeof token !== "string" || !token)
    throw githubAppFailure(answer, now())
  const at = now()
  // By this computer's clock, which may be hours away from GitHub's.
  const life = Date.parse(String(expires_at)) - Date.parse(answer.headers.date ?? "")
  const lasts = life > 0 ? Math.min(life, TOKEN_LIFE_MS) : TOKEN_LIFE_MS
  return { accessToken: token, expiresAt: new Date(at + lasts).toISOString(), at }
}

/** Drops the entry again when the token cannot be made. */
function keep(id: string, making: Promise<IssuedToken>): Promise<IssuedToken> {
  tokens.set(id, making)
  making.catch(() => {
    if (tokens.get(id) === making) tokens.delete(id)
  })
  return making
}

export interface GithubAppExchangeDeps extends GithubAppDeps {
  /** GitHub no longer accepts the App's key. */
  onKeyRefused: (ref: string, key: ConnectionKeyUse & { secret: string }) => Promise<void>
  /** GitHub's word on the installation: what it is, or why it cannot be used. */
  onInstallation: (
    ref: string,
    found: GithubInstallation | "revoked" | "suspended"
  ) => Promise<void>
}

/** Makes or reuses the token for one request. Registered for GitHub App connections. */
export function githubAppExchange(deps: GithubAppExchangeDeps): ConnectionKeyExchange {
  const now = deps.now ?? Date.now
  return async (row, key, target) => {
    const app: GithubApp = {
      appId: githubAppIdOf(row),
      host: githubHostOfConnection(row),
      privateKey: key.secret,
    }
    const source = sourceOf(row.id, key)
    const want = async (): Promise<Wanted> => {
      const installation = await installationOf(app, row, source, deps, now())
      if (installation.suspended) throw new GithubAppError("suspended")
      const { repositories, permissions } = wantedFor(target, installation)
      const known = repositories && outside.get(outsideId(source, repositories[0]))
      return target.access === "read" &&
        known !== undefined &&
        now() - known < INSTALLATION_FRESH_MS
        ? { permissions }
        : { ...(repositories ? { repositories } : {}), permissions }
    }
    const tokenFor = async (wanted: Wanted): Promise<IssuedToken> => {
      const id = `${source}${JSON.stringify(wanted)}`
      let making = tokens.get(id)
      // One that fails while others wait for it fails for all of them.
      const held = await making
      if (!held || Date.parse(held.expiresAt) <= now() + REFRESH_BEFORE_MS) {
        // Another request may have asked for it while this one looked.
        const current = tokens.get(id)
        if (current && current !== making) making = current
        else {
          assertMayAsk(row, now())
          forgetExpired(now())
          making = keep(id, issue(app, row.principalId, wanted, deps, now))
        }
      }
      const token = await making!
      uses.set(token.accessToken, { source, id, at: token.at, making: making! })
      return token
    }
    try {
      const wanted = await want()
      const token = await tokenFor(wanted).catch(async (error: unknown) => {
        if (!(error instanceof GithubAppError) || error.status !== 422) throw error
        // The owner may have taken a permission back, or the repository is not
        // one of the installation's, or goes by another name now.
        installations.delete(source)
        const current = await want()
        if (JSON.stringify(current) !== JSON.stringify(wanted)) return tokenFor(current)
        if (!wanted.repositories) throw error
        if (target.access === "write") throw new GithubRepositoryNotInstalled(target)
        const token = await tokenFor({ permissions: wanted.permissions })
        outside.set(outsideId(source, wanted.repositories[0]), now())
        return token
      })
      return { accessToken: token.accessToken, expiresAt: token.expiresAt }
    } catch (error) {
      if (!(error instanceof GithubAppError)) throw error
      switch (error.problem) {
        case "refused":
        case "malformed":
          await deps.onKeyRefused(row.id, key)
          throw new ConnectionKeyUnavailable("key-rejected", target, key.id)
        case "paused":
          await getConnectionManager().pauseConnection(row.id, error.until!)
          throw new GithubPausedError(error.until!, now())
        case "not-installed":
        case "suspended": {
          const state = error.problem === "suspended" ? "suspended" : "revoked"
          await deps.onInstallation(row.id, state)
          throw new GithubInstallationUnavailable(state, target)
        }
        default:
          throw error
      }
    }
  }
}

/** What was already tried for one request. */
export interface GithubResend {
  /** The token it waited for. */
  waitedFor?: string
  renewed?: true
  /** What GitHub said the request needs besides what its address told. */
  widened?: GithubNeed
}

/** What the next try is for. */
export function resentGithubTarget<T extends Pick<ConnectionKeyTarget, "need">>(
  target: T,
  { widened }: GithubResend
): T {
  const { need } = target
  if (!widened || !need?.permissions) return target
  return { ...target, need: { ...need, permissions: { ...need.permissions, ...widened } } }
}

/**
 * Whether a refused request should be sent once more, with the token it gets
 * then. Nothing was done with it: GitHub refuses before it acts.
 *
 * A 401 is worth one new token, and a moment's wait for one that was just
 * made. A 403 that names a permission the address did not tell is worth a
 * token that has it. False for any token that was not made here.
 */
export async function shouldResendGithubRequest(
  accessToken: string,
  target: Pick<ConnectionKeyTarget, "access" | "need">,
  answer: GithubLimitAnswer & { accepted: string | null | undefined },
  tried: GithubResend,
  deps: Pick<GithubAppDeps, "now"> = {}
): Promise<boolean> {
  const use = uses.get(accessToken)
  if (!use) return false
  const now = (deps.now ?? Date.now)()
  if (answer.status === 401) {
    // Several requests may have shared it. Once one of them had it replaced, the
    // others' refusals are about a token nobody uses any more.
    if (tokens.get(use.id) === use.making) {
      if (now - use.at < SETTLING_MS && tried.waitedFor !== accessToken) {
        tried.waitedFor = accessToken
        await new Promise((resolve) => setTimeout(resolve, SETTLING_WAIT_MS))
        return true
      }
      tokens.delete(use.id)
    }
    if (tried.renewed) return false
    return (tried.renewed = true)
  }
  // A limit also answers 403, and then nothing may be sent at all.
  if (answer.status !== 403 || tried.widened || githubRetryAt(answer, now) !== undefined)
    return false
  const installation = installations.get(use.source)
  const known = await installation?.asked.catch(() => undefined)
  const asked = target.need?.permissions
  const news = known && asked && permissionNews(answer.accepted, asked, known, target.access)
  if (news) {
    tried.widened = news
    return true
  }
  // What the owner allows may have changed since it was asked.
  if (installation && now - installation.at > REFUSAL_FRESH_MS) installations.delete(use.source)
  return false
}

/** What a token for the request lacked of the first choice GitHub accepts and the owner allows. */
function permissionNews(
  accepted: string | null | undefined,
  asked: GithubNeed,
  { permissions }: GithubInstallation,
  access: "read" | "write"
): GithubNeed | undefined {
  const granted = githubPermissionList(permissions)
  const lacking = acceptedGithubPermissions(accepted)
    .filter(
      (choice) =>
        !missingGithubPermissions(githubPermissionList(choice), granted).length &&
        // A read never comes to write on the way.
        (access === "write" || !Object.values(choice).includes("write"))
    )
    .map((choice) =>
      Object.entries(choice).filter(
        // Every token may read metadata.
        ([name, level]) => name !== "metadata" && asked[name] !== level && asked[name] !== "write"
      )
    )
  // A token that had all of one choice was refused for something else.
  if (!lacking.length || lacking.some((names) => !names.length)) return undefined
  return Object.fromEntries(lacking[0])
}
