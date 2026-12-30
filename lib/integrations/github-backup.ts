/** Encrypted backups written through a connected GitHub account (ADR-0287). */

import { getAuthConnection } from "@/lib/db/auth-connections"
import type { OpenGithubBackupAccount } from "@/lib/data/destinations/config"
import { GITHUB_DOT_COM } from "@/lib/github/host"
import { lowerHeaders } from "@/lib/utils/headers"
import { isGithubProvider } from "./github-account"
import {
  createGithubOctokitFetch,
  githubGitTarget,
  githubRefusalAnswer,
  openGithubCredential,
} from "./github-request"

export const openGithubBackupAccount: OpenGithubBackupAccount = async (
  connectionRef,
  credentialContext
) => {
  const row = await getAuthConnection(connectionRef)
  // Backups only go to github.com; a token of another deployment is worth nothing there.
  if (!row || !isGithubProvider(row.providerId) || row.issuer !== GITHUB_DOT_COM.webBaseUrl)
    return undefined
  const account = { id: row.id, connectionId: row.id }
  const authority = { credentialContext }
  return {
    async token(repository) {
      try {
        const target = githubGitTarget(repository, "write")
        return (await openGithubCredential(account, target, authority)).token
      } catch (error) {
        if (githubRefusalAnswer(error)) return null
        throw error
      }
    },
    http(repository, http) {
      const send = createGithubOctokitFetch(account, authority, {
        about: repository,
        host: GITHUB_DOT_COM,
        fetch: async (url, init = {}) => {
          const answer = await http({
            url,
            method: init.method ?? "GET",
            headers: lowerHeaders(new Headers(init.headers)),
            ...(typeof init.body === "string" ? { body: init.body } : {}),
          })
          return new Response(answer.body || null, answer)
        },
      })
      return async ({ url, method, headers, body }) => {
        const response = await send(url, { method, headers, body })
        return {
          status: response.status,
          headers: lowerHeaders(response.headers),
          body: await response.text(),
        }
      }
    },
  }
}
