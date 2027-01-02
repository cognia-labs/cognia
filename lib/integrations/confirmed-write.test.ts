/** @jest-environment jsdom */
/** What a person's confirmation lets their own GitHub token send (ADR-0243). */
import type { IntegrationActionHandler } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { updateIntegrationActionJob } from "@/lib/db/integrations"
import type { IntegrationAccountRow, IntegrationActionJobRow } from "@/lib/db/integration-types"
import { getDb } from "@/lib/db/schema"
import { createGithubIssue } from "@/lib/issues/github-writeback"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN, startToolExecutionRun } from "@/lib/execution/acting-authority"
import { addPersonalMarksToRun } from "@/lib/execution/personal-marks"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { githubActionTargets } from "@/lib/policy/action-review/github-targets"
import {
  approveIntegrationActionJob,
  executeIntegrationAction,
  runIntegrationActionJob,
  type IntegrationActionCaller,
} from "./action-runner"
import {
  confirmedWriteDigest,
  isConfirmedWrite,
  issuePublicationMarker,
  sendsOnlyConfirmed,
} from "./confirmed-write"
import { setGithubAccess } from "./github-access"
import { connectGithubToken } from "./github-connection"
import {
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
} from "./github-test-support"

jest.mock("@/lib/network/proxy-fetch", () => ({ proxyFetch: jest.fn() }))
jest.mock("./runtime-owner", () => ({ isIntegrationRuntimeOwner: jest.fn(async () => true) }))

const own = fineGrained("own")
const api = "https://api.github.com"
const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
let github: ReturnType<typeof scriptedGithub>
let account: IntegrationAccountRow
let handler: IntegrationActionHandler

/** The plugin's comment: it looks for an earlier copy first, page by page, then posts. */
const comment: IntegrationActionHandler = async (input, context) => {
  const { repoFullName, issueNumber, body } = input as Record<string, string>
  const path = `${api}/repos/${repoFullName}/issues/${issueNumber}/comments`
  for (const page of [1, 2])
    await context.authenticatedRequest(`${path}?per_page=100&page=${page}`, { method: "GET" })
  const answer = await context.authenticatedRequest<{ message?: string }>(path, {
    method: "POST",
    body: JSON.stringify({ body }),
  })
  if (answer.status >= 300) throw new Error(`GitHub API failure: ${answer.status}`)
  return { ok: true }
}

const input = { repoFullName: "octo/notes", issueNumber: 7, body: "Fixed in 1.2" }
const pressed: Extract<IntegrationActionCaller, { kind: "person" }> = {
  kind: "person",
  surface: "issue-writeback",
  localAuthorization: LOCAL_PERSON_RUN,
  sawInput: true,
}
const send = (caller?: IntegrationActionCaller, content: Record<string, unknown> = input) =>
  executeIntegrationAction(
    "github-delivery",
    { integrationId: "github", accountId: account.id, actionId: "commentIssue", input: content },
    caller,
    caller?.kind === "person" ? { localAuthorization: LOCAL_PERSON_RUN } : undefined
  )
/** The dialog: it queues the write and releases it in the same press. */
const press = async (caller = pressed) => {
  const job = await send(caller)
  return job.status === "awaiting_approval" ? approveIntegrationActionJob(job.id) : job
}
const methods = () => github.requests.map(({ method }) => method)

beforeEach(async () => {
  await restoreDb()
  host = installGithubHost()
  handler = comment
  installGithubPlugin({
    repositoryWrites: ["commentIssue", "createIssue"],
    handlers: {
      commentIssue: (value, context) => handler(value, context),
      createIssue: async ({ repoFullName, title, body }, context) => {
        const path = `${api}/repos/${repoFullName}/issues`
        await context.authenticatedRequest(`${path}?state=all`)
        const marker = await issuePublicationMarker(context.jobId)
        const answer = await context.authenticatedRequest(path, {
          method: "POST",
          body: JSON.stringify({ title, body: `${body}\n\n${marker}` }),
        })
        if (answer.status >= 300) throw new Error(`GitHub API failure: ${answer.status}`)
        return answer.data
      },
    },
  })
  github = scriptedGithub({ [own]: githubUser(42, "octo") })
  jest.mocked(proxyFetch).mockImplementation(github.fetch as never)
  account = (await connectGithubToken({ token: own })).account
  await setGithubAccess(account, "write")
  github.requests.length = 0
})
afterEach(() => host.dispose())

describe("a write the person read in full and sent", () => {
  it("goes out with their own token", async () => {
    const job = await press()
    expect({ status: job.status, error: job.error }).toEqual({ status: "succeeded" })
    expect(methods()).toEqual(["GET", "GET", "POST"])
    expect(new Set(github.requests.map(({ token }) => token))).toEqual(new Set([own]))
  })

  it("goes out on a later attempt too, when the job already carries their mark", async () => {
    let failures = 1
    github.answer = ({ method }) =>
      method === "GET" && failures-- > 0 ? { status: 502 } : { body: {} }
    handler = async (value, context) => {
      const answer = await context.authenticatedRequest(`${api}/repos/octo/notes/issues/7`)
      if (answer.status >= 300) throw new Error("GitHub API failure: 502")
      return comment(value, context)
    }
    const waiting = await press()
    expect(waiting.status).toBe("retry_wait")
    expect(
      (await getDb().executionRuns.get(`execution:job:integration:${waiting.id}`))?.personalMarks
    ).toMatchObject([{ source: "github-user" }])
    await updateIntegrationActionJob(waiting.id, { nextAttemptAt: new Date(0).toISOString() })
    await expect(runIntegrationActionJob(waiting.id)).resolves.toMatchObject({
      status: "succeeded",
    })
    expect(methods().filter((method) => method === "POST")).toHaveLength(1)
  })
})

describe("what the confirmation does not cover", () => {
  const blocked = async (job: IntegrationActionJobRow) => {
    expect(job).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/^Withheld: |private content/),
    })
    expect(methods()).not.toContain("POST")
  }

  it("a surface that did not show the content", async () => {
    await blocked(await press({ ...pressed, sawInput: undefined }))
  })

  it("a write a chat asked for, approved or not", async () => {
    const chat = await startToolExecutionRun("chat", { localAuthorization: LOCAL_PERSON_RUN })
    const job = await send({ kind: "tool-call", sessionId: "chat", executionRunId: chat.id })
    expect(job.status).toBe("awaiting_approval")
    await blocked(await approveIntegrationActionJob(job.id, { actor: "person" }))
  })

  it("a job whose input is no longer what was confirmed", async () => {
    github.answer = () => ({ status: 502 })
    handler = async (_value, context) => {
      await context.authenticatedRequest(`${api}/repos/octo/notes/issues/7`)
      throw new Error("GitHub API failure: 502")
    }
    const waiting = await press()
    handler = comment
    await updateIntegrationActionJob(waiting.id, {
      input: { ...input, body: "Something else" },
      nextAttemptAt: new Date(0).toISOString(),
    })
    await blocked(await runIntegrationActionJob(waiting.id))
  })

  it("personal content from anywhere else", async () => {
    handler = async (value, context) => {
      await addPersonalMarksToRun(
        { executionRunId: `execution:job:integration:${context.jobId}` },
        [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }]
      )
      return comment(value, context)
    }
    await blocked(await press())
  })

  it.each<[string, string, string]>([
    ["another repository", "/repos/octo/public/issues/7/comments", input.body],
    ["an address that names no repository", "/gists", input.body],
    ["text the person did not see", "/repos/octo/notes/issues/7/comments", "Read elsewhere"],
    ["text in the address", "/repos/octo/notes/issues/7/comments?note=secret", input.body],
  ])("%s", async (_name, path, body) => {
    handler = async (_value, context) => {
      await context.authenticatedRequest(`${api}/repos/octo/notes/issues/7`)
      await context.authenticatedRequest(`${api}${path}`, {
        method: "POST",
        body: JSON.stringify({ body }),
      })
      return { ok: true }
    }
    await blocked(await press())
  })

  it("reading another repository on the way", async () => {
    handler = async (value, context) => {
      await context.authenticatedRequest(`${api}/repos/octo/notes/issues/7`)
      await context.authenticatedRequest(`${api}/repos/octo/secret/issues/1`)
      return comment(value, context)
    }
    await blocked(await press())
    expect(github.requests.map(({ url }) => url).join()).not.toContain("octo/secret")
  })
})

describe("publishing an issue", () => {
  const publish = (issue: { title?: string; sawInput?: true } = { sawInput: true }) =>
    createGithubIssue(
      {
        repoFullName: "octo/notes",
        title: "Crash on save",
        body: "Steps",
        idempotencyKey: "issue-publish:i1:octo/notes",
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
        ...issue,
      },
      { resolveAccount: async () => account }
    )
  beforeEach(() => {
    github.answer = ({ method }) =>
      method === "POST" ? { status: 201, body: { number: 9 } } : { body: [] }
  })

  it("opens it once, however often the press is repeated", async () => {
    await expect(publish()).resolves.toMatchObject({ number: 9 })
    await expect(publish()).resolves.toMatchObject({ number: 9 })
    expect(methods().filter((method) => method === "POST")).toHaveLength(1)
  })

  it("can be tried again after a try that sent nothing, also with new words", async () => {
    await expect(publish({})).rejects.toMatchObject({ code: "rejected" })
    expect(methods()).not.toContain("POST")
    await expect(publish({ title: "Crash on close", sawInput: true })).resolves.toMatchObject({
      number: 9,
    })
  })

  it("is not sent again while GitHub's answer to the last try is unknown", async () => {
    github.answer = ({ method }) => (method === "POST" ? { offline: true } : { body: [] })
    await expect(publish()).rejects.toMatchObject({ code: "unknown-outcome" })
    github.answer = () => ({ body: [] })
    await expect(publish()).rejects.toMatchObject({ code: "unknown-outcome" })
    expect(methods().filter((method) => method === "POST")).toHaveLength(1)
  })
})

describe("sendsOnlyConfirmed", () => {
  const targets = githubActionTargets(
    { scopeSelectors: [{ kind: "repository", jsonPointer: "/repoFullName" }] } as never,
    { repoFullName: "octo/notes", issueNumber: 7 }
  )
  const patch = (body: unknown) =>
    sendsOnlyConfirmed(
      { url: `${api}/repos/octo/notes/issues/7`, method: "PATCH", body: JSON.stringify(body) },
      { input: { reason: "not_planned", labels: ["bug"] }, targets }
    )

  it("knows the words a button stands for", () => {
    expect(patch({ state: "closed", state_reason: "not_planned" })).toBe(true)
    expect(patch({ labels: ["bug"] })).toBe(true)
    expect(patch({ labels: ["bug", "urgent"] })).toBe(false)
  })

  it("covers nothing when the repository is not known", () => {
    const request = { url: `${api}/repos/octo/notes/issues/7`, method: "GET" }
    expect(sendsOnlyConfirmed(request, { input: {}, targets: [] })).toBe(false)
    expect(sendsOnlyConfirmed({ ...request, url: "not a url" }, { input: {}, targets })).toBe(false)
  })

  it("lets the job's own issue marker through, and nothing else beside the shown text", async () => {
    const issueMarker = await issuePublicationMarker("job-1")
    const create = (body: string) =>
      sendsOnlyConfirmed(
        {
          url: `${api}/repos/octo/notes/issues`,
          method: "POST",
          body: JSON.stringify({ title: "Crash", body }),
        },
        { input: { title: "Crash", body: "Steps" }, targets, issueMarker }
      )
    expect(issueMarker).toMatch(/^<!-- cognia-issue:v1:[a-f0-9]{64} -->$/)
    expect(create(`Steps\n\n${issueMarker}`)).toBe(true)
    expect(create(issueMarker)).toBe(true)
    expect(create(`Steps\n\n${await issuePublicationMarker("job-2")}`)).toBe(false)
    expect(create(`Steps and a secret\n\n${issueMarker}`)).toBe(false)
    expect(create(`Steps\n\n${issueMarker} secret`)).toBe(false)
  })

  it("does not read a body it cannot check", () => {
    const request = { url: `${api}/repos/octo/notes/issues/7`, method: "PATCH", body: "body=x" }
    expect(sendsOnlyConfirmed(request, { input: {}, targets })).toBe(false)
  })
})

it("ties a confirmation to the account, the action and the input", async () => {
  const job = { pluginId: "p", integrationId: "i", accountId: "a", actionId: "x", input: { n: 1 } }
  const confirmedDigest = await confirmedWriteDigest(job)
  const row = { ...job, confirmedDigest } as unknown as IntegrationActionJobRow
  await expect(isConfirmedWrite(row)).resolves.toBe(true)
  await expect(isConfirmedWrite({ ...row, accountId: "b" })).resolves.toBe(false)
  await expect(isConfirmedWrite({ ...row, input: { n: 2 } })).resolves.toBe(false)
  await expect(isConfirmedWrite({ ...row, confirmedDigest: undefined })).resolves.toBe(false)
})
