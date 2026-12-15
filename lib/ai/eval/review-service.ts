import {
  buildBlindAssignments,
  evalInputParts,
  LAB_JUDGE_RUBRICS,
  type BlindPairInput,
  type BlindPrivateMapping,
  type BlindPublicAssignment,
  type EvalReportCaseEvidence,
  type EvalCase,
} from "@cognia/eval-core"
import { matchToolArguments } from "@cognia/eval-core/scorers/tool-correctness"
import {
  createEvalDataKey,
  decryptEvalArtifact,
  encryptEvalArtifact,
  unwrapEvalDataKey,
  wrapEvalDataKey,
  type EvalEncryptedEnvelope,
  type EvalWrappedDataKey,
} from "./artifact-crypto"
import {
  compareEvalAdjudications,
  latestEvalReviewBatch,
  pendingReviewResult,
  mergeEvalReviewVotes,
  type EvalAdjudicationRow,
  type EvalReviewBatchRow,
  type EvalReviewVoteRow,
} from "@/lib/db/eval-lab"
import { getDb } from "@/lib/db/schema"
import { refreshEvalRecommendationAfterReview, type EvalFinalizationScope } from "./finalization"

function captureScope(): EvalFinalizationScope {
  return { db: getDb(), assertActive: () => {} }
}

interface OpenReviewBatch {
  assignments: BlindPublicAssignment[]
  privateMapping: Record<string, BlindPrivateMapping>
}

export interface EvalReviewBundle {
  schema: "cognia-eval-review/v1"
  wrappedKey: EvalWrappedDataKey
  payload: EvalEncryptedEnvelope
}

interface EvalReviewBundlePayload {
  batchId: string
  experimentId: string
  blindedAssignmentDigest: string
  assignments: BlindPublicAssignment[]
  votes: EvalReviewVoteRow[]
}

async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  const hash = await crypto.subtle.digest(
    "SHA-256",
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  )
  return `sha256:${Array.from(new Uint8Array(hash))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`
}

export async function createBlindReviewBatch(
  input: {
    experimentId: string
    pairs: BlindPairInput[]
    reviewSources?: EvalCase[]
    seed: number
    artifactKey: Uint8Array
  },
  scope = captureScope(),
  reuseExisting = false
): Promise<EvalReviewBatchRow> {
  scope.assertActive()
  if (!input.pairs.length) throw new Error("A review batch requires at least one comparison pair")
  const blinded = buildBlindAssignments(input.pairs, input.seed)
  const now = Date.now()
  const row: EvalReviewBatchRow = {
    id: crypto.randomUUID(),
    experimentId: input.experimentId,
    status: "open",
    blindedAssignmentDigest: await digest(blinded.publicAssignments),
    assignmentCount: blinded.publicAssignments.length,
    ...(input.reviewSources?.length
      ? {
          encryptedReviewSources: await encryptEvalArtifact(input.artifactKey, input.reviewSources),
          reviewSourceDigest: await digest(input.reviewSources),
        }
      : {}),
    encryptedAssignments: await encryptEvalArtifact(input.artifactKey, blinded.publicAssignments),
    encryptedPrivateMapping: await encryptEvalArtifact(input.artifactKey, blinded.privateMapping),
    createdAt: now,
    updatedAt: now,
  }
  scope.assertActive()
  return scope.db.transaction(
    "rw",
    scope.db.evalReviewBatches,
    scope.db.evalRecommendations,
    async () => {
      scope.assertActive()
      const latest = await latestEvalReviewBatch(scope.db, input.experimentId)
      scope.assertActive()
      if (
        reuseExisting &&
        latest?.blindedAssignmentDigest === row.blindedAssignmentDigest &&
        latest.reviewSourceDigest === row.reviewSourceDigest
      )
        return latest
      row.createdAt = Math.max(row.createdAt, (latest?.createdAt ?? 0) + 1)
      row.updatedAt = row.createdAt
      await invalidateRecommendation(scope, input.experimentId)
      await scope.db.evalReviewBatches.add(row)
      scope.assertActive()
      return row
    }
  )
}

/** The private authorization inputs never travel with the review bundle. */
async function assertReviewAccess(
  batch: EvalReviewBatchRow,
  artifactKey: Uint8Array,
  scope: EvalFinalizationScope
) {
  if (!batch.encryptedReviewSources) return
  const sources = await decryptEvalArtifact<EvalCase[]>(artifactKey, batch.encryptedReviewSources)
  const { personalEvalCaseForRun } = await import("./service")
  scope.assertActive()
  for (const source of sources) {
    const approved = await personalEvalCaseForRun(source)
    scope.assertActive()
    if (approved.capability === "withheld")
      throw new Error("Required review context is no longer available")
  }
}

export async function openBlindReviewBatch(
  batchId: string,
  artifactKey: Uint8Array,
  scope = captureScope()
): Promise<OpenReviewBatch> {
  scope.assertActive()
  const batch = await scope.db.evalReviewBatches.get(batchId)
  if (!batch?.encryptedAssignments || !batch.encryptedPrivateMapping) {
    throw new Error(`Evaluation review batch ${batchId} is unavailable`)
  }
  await assertReviewAccess(batch, artifactKey, scope)
  const [assignments, privateMapping] = await Promise.all([
    decryptEvalArtifact<BlindPublicAssignment[]>(artifactKey, batch.encryptedAssignments),
    decryptEvalArtifact<Record<string, BlindPrivateMapping>>(
      artifactKey,
      batch.encryptedPrivateMapping
    ),
  ])
  scope.assertActive()
  return { assignments, privateMapping }
}

export async function createEvalReviewBundle(
  batchId: string,
  artifactKey: Uint8Array,
  votes: EvalReviewVoteRow[],
  password: string,
  scope = captureScope()
): Promise<EvalReviewBundle> {
  scope.assertActive()
  const batch = await scope.db.evalReviewBatches.get(batchId)
  if (!batch) throw new Error(`Evaluation review batch ${batchId} not found`)
  const { assignments } = await openBlindReviewBatch(batchId, artifactKey, scope)
  const dataKey = createEvalDataKey()
  const payload: EvalReviewBundlePayload = {
    batchId,
    experimentId: batch.experimentId,
    blindedAssignmentDigest: batch.blindedAssignmentDigest,
    assignments,
    votes,
  }
  const bundle: EvalReviewBundle = {
    schema: "cognia-eval-review/v1",
    wrappedKey: await wrapEvalDataKey(dataKey, password),
    payload: await encryptEvalArtifact(dataKey, payload),
  }
  scope.assertActive()
  return bundle
}

export async function importEvalReviewBundle(
  bundle: EvalReviewBundle,
  password: string,
  scope = captureScope(),
  expected?: { experimentId: string; batchId: string }
): Promise<number> {
  scope.assertActive()
  if (bundle.schema !== "cognia-eval-review/v1") {
    throw new Error("Unsupported evaluation review bundle")
  }
  const payload = await decryptEvalArtifact<EvalReviewBundlePayload>(
    await unwrapEvalDataKey(bundle.wrappedKey, password),
    bundle.payload
  )
  scope.assertActive()
  if (
    expected &&
    (payload.experimentId !== expected.experimentId || payload.batchId !== expected.batchId)
  ) {
    throw new Error("Review bundle does not match the selected evaluation batch")
  }
  const batch = await scope.db.evalReviewBatches.get(payload.batchId)
  if (!batch || batch.experimentId !== payload.experimentId) {
    throw new Error("Review bundle does not match a local evaluation batch")
  }
  if (
    payload.blindedAssignmentDigest !== batch.blindedAssignmentDigest ||
    (await digest(payload.assignments)) !== batch.blindedAssignmentDigest
  ) {
    throw new Error("Review assignment digest mismatch")
  }
  if (
    payload.votes.some(
      (vote) => vote.batchId !== batch.id || vote.experimentId !== batch.experimentId
    )
  ) {
    throw new Error("Review bundle contains votes for another batch")
  }
  const pairs = new Map(payload.assignments.map((assignment) => [assignment.pairId, assignment]))
  if (
    payload.votes.some(
      (vote) =>
        !pairs.has(vote.pairId) ||
        (pairs.get(vote.pairId)?.unjudgeable && vote.preference !== "abstain") ||
        !vote.id ||
        !vote.reviewerId?.trim() ||
        !["a", "b", "tie", "abstain"].includes(vote.preference) ||
        !Number.isFinite(vote.createdAt)
    )
  ) {
    throw new Error("Review bundle contains an invalid vote")
  }
  scope.assertActive()
  return scope.db.transaction(
    "rw",
    [scope.db.evalReviewVotes, scope.db.evalReviewBatches, scope.db.evalRecommendations],
    async () => {
      scope.assertActive()
      const result = await mergeEvalReviewVotes(payload.votes, scope)
      scope.assertActive()
      if (result > 0) await advanceReviewRevision(scope, batch.id)
      scope.assertActive()
      return result
    }
  )
}

export async function adjudicateEvalReview(
  input: {
    batchId: string
    pairId: string
    adjudicatorId: string
    decision: EvalAdjudicationRow["decision"]
    reasoning?: string
    artifactKey: Uint8Array
  },
  scope = captureScope(),
  decisionDigest?: string
): Promise<EvalAdjudicationRow> {
  scope.assertActive()
  const batch = await scope.db.evalReviewBatches.get(input.batchId)
  if (!batch) throw new Error(`Evaluation review batch ${input.batchId} not found`)
  const row: EvalAdjudicationRow = {
    id: crypto.randomUUID(),
    decisionDigest,
    batchId: input.batchId,
    pairId: input.pairId,
    adjudicatorId: input.adjudicatorId,
    decision: input.decision,
    ...(input.reasoning
      ? {
          encryptedReasoning: await encryptEvalArtifact(input.artifactKey, {
            reasoning: input.reasoning,
          }),
        }
      : {}),
    createdAt: Date.now(),
  }
  scope.assertActive()
  const saved = await scope.db.transaction(
    "rw",
    [scope.db.evalAdjudications, scope.db.evalReviewBatches, scope.db.evalRecommendations],
    async () => {
      scope.assertActive()
      const previous = await scope.db.evalAdjudications
        .where("[batchId+pairId]")
        .equals([batch.id, input.pairId])
        .toArray()
      const latest = previous.sort(compareEvalAdjudications).at(-1)
      scope.assertActive()
      if (decisionDigest && latest?.decisionDigest === decisionDigest) return latest
      row.reviewRevision = await advanceReviewRevision(scope, batch.id)
      await scope.db.evalAdjudications.add(row)
      scope.assertActive()
      await scope.db.evalReviewBatches.update(batch.id, {
        status: "adjudicated",
        updatedAt: Date.now(),
      })
      scope.assertActive()
      return row
    }
  )
  scope.assertActive()
  return saved
}

export function reviewAgreement(
  votes: Array<Pick<EvalReviewVoteRow, "pairId" | "reviewerId" | "preference">>
): { eligiblePairs: number; agreedPairs: number; agreementRate: number } {
  const byPair = new Map<string, Set<EvalReviewVoteRow["preference"]>>()
  const reviewersByPair = new Map<string, Set<string>>()
  for (const vote of votes) {
    if (vote.preference === "abstain") continue
    const preferences = byPair.get(vote.pairId) ?? new Set()
    preferences.add(vote.preference)
    byPair.set(vote.pairId, preferences)
    const reviewers = reviewersByPair.get(vote.pairId) ?? new Set()
    reviewers.add(vote.reviewerId)
    reviewersByPair.set(vote.pairId, reviewers)
  }
  const eligible = [...byPair.keys()].filter(
    (pairId) => (reviewersByPair.get(pairId)?.size ?? 0) >= 2
  )
  const agreedPairs = eligible.filter((pairId) => byPair.get(pairId)?.size === 1).length
  return {
    eligiblePairs: eligible.length,
    agreedPairs,
    agreementRate: eligible.length ? agreedPairs / eligible.length : 0,
  }
}

function blindToolCalls(row: EvalReportCaseEvidence) {
  const rule = row.case.reference
  if (!rule?.expectedTools && !rule?.expectedToolArgs) return
  const expected = rule.expectedToolArgs ?? {}
  const names = new Set([...(rule.expectedTools ?? []), ...Object.keys(expected)])
  const calls: NonNullable<BlindPairInput["first"]["toolCalls"]> = []
  for (const call of row.sample.toolCalls) {
    const name = names.has(call.name) ? call.name : null
    const argsRequired = Object.hasOwn(expected, call.name)
    const argsMatch = argsRequired ? matchToolArguments(call, expected[call.name]) : undefined
    if (argsRequired && argsMatch === undefined) return null
    calls.push({
      name,
      ...(argsRequired ? { argsMatch } : {}),
      ...(call.errored ? { errored: true } : {}),
    })
  }
  return calls
}

function blindReviewContext(left: EvalReportCaseEvidence, right: EvalReportCaseEvidence) {
  const parts = evalInputParts(left.case)
  const question = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  if (
    !question.trim() ||
    parts.some((part) => part.type === "asset") ||
    [left, right].some(
      (row) =>
        row.evidenceWithheld || row.sample.evidenceWithheld || row.case.capability === "withheld"
    )
  )
    return { unjudgeable: true }

  const rule = left.case.reference
  // Raw retrieval passages are outside the blind bundle. Explicit abstention
  // rules are judged from the answer alone, just as in the recall scorer.
  const required = rule?.requiredScorerIds ?? []
  if (
    required.includes("rag-faithfulness") ||
    required.includes("rag-context-precision") ||
    (!rule?.expectedAbstentions?.length &&
      (rule?.expectedContext?.length || required.includes("rag-context-recall")))
  )
    return { unjudgeable: true }
  const criteria: string[] = LAB_JUDGE_RUBRICS.map(({ rubric }) => rubric)
  if (rule) {
    const details = JSON.stringify({
      grading: rule.grading,
      expectedContains: rule.expectedContains,
      containsCaseSensitive: rule.containsCaseSensitive,
      requiredScorerIds: rule.requiredScorerIds,
      expectedTools: rule.expectedTools,
      expectedToolArgs: rule.expectedToolArgs,
      expectedContext: rule.expectedContext,
      expectedAbstentions: rule.expectedAbstentions,
    })
    if (details !== "{}") criteria.push(details)
  }
  return {
    question,
    history: left.case.history,
    reference: rule?.expectedOutput ?? rule?.expectedContains?.join(", "),
    rubric: criteria.join("\n"),
  }
}

export function buildBlindReviewPairs(cases: EvalReportCaseEvidence[]): BlindPairInput[] {
  const groups = new Map<string, EvalReportCaseEvidence[]>()
  for (const item of cases) {
    const key = `${item.case.id}:${item.repetition}`
    const rows = groups.get(key) ?? []
    rows.push(item)
    groups.set(key, rows)
  }
  const pairs: BlindPairInput[] = []
  for (const rows of groups.values()) {
    const sorted = [...rows].sort((left, right) => left.variantId.localeCompare(right.variantId))
    for (let leftIndex = 0; leftIndex < sorted.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < sorted.length; rightIndex += 1) {
        const left = sorted[leftIndex]
        const right = sorted[rightIndex]
        const context = blindReviewContext(left, right)
        const firstCalls = !context.unjudgeable ? blindToolCalls(left) : undefined
        const secondCalls = !context.unjudgeable ? blindToolCalls(right) : undefined
        const unavailable = context.unjudgeable || firstCalls === null || secondCalls === null
        pairs.push({
          pairId: `pair-${pairs.length + 1}`,
          ...(unavailable ? { unjudgeable: true } : context),
          first: {
            variantId: left.variantId,
            sampleId: left.sampleId,
            output: unavailable ? "" : left.sample.output,
            ...(!unavailable && firstCalls ? { toolCalls: firstCalls } : {}),
          },
          second: {
            variantId: right.variantId,
            sampleId: right.sampleId,
            output: unavailable ? "" : right.sample.output,
            ...(!unavailable && secondCalls ? { toolCalls: secondCalls } : {}),
          },
        })
      }
    }
  }
  return pairs
}

async function invalidateRecommendation(scope: EvalFinalizationScope, experimentId: string) {
  const table = scope.db.evalRecommendations
  const row = await table.where("experimentId").equals(experimentId).first()
  scope.assertActive()
  if (row && row.result.reason !== "review_pending")
    await table.update(row.id, { result: pendingReviewResult })
}

/** Must be called in the same transaction as the review mutation. */
async function advanceReviewRevision(
  scope: EvalFinalizationScope,
  batchId: string
): Promise<number> {
  scope.assertActive()
  const batch = await scope.db.evalReviewBatches.get(batchId)
  scope.assertActive()
  if (!batch) throw new Error("Review batch is unavailable")
  if ((await latestEvalReviewBatch(scope.db, batch.experimentId))?.id !== batchId)
    throw new Error("Review batch was superseded")
  await invalidateRecommendation(scope, batch.experimentId)
  const reviewRevision = (batch.reviewRevision ?? 0) + 1
  await scope.db.evalReviewBatches.update(batchId, { reviewRevision, updatedAt: Date.now() })
  scope.assertActive()
  return reviewRevision
}

export interface EvalReviewSnapshot {
  batchId: string
  recommendationPending: boolean
  assignments: BlindPublicAssignment[]
  votes: Array<Pick<EvalReviewVoteRow, "id" | "pairId" | "reviewerId" | "preference">>
  agreement: ReturnType<typeof reviewAgreement>
}

export interface EvalReviewMutationResult {
  snapshot: EvalReviewSnapshot
  recommendation: { status: "updated" | "deferred" } | { status: "pending"; message: string }
}

export interface EvalReviewService {
  readonly scopeId: string
  load(input: { experimentId: string }): Promise<EvalReviewSnapshot | null>
  open(input: {
    experimentId: string
    cases: EvalReportCaseEvidence[]
    seed: number
  }): Promise<EvalReviewSnapshot>
  vote(input: {
    experimentId: string
    batchId: string
    pairId: string
    reviewerId: string
    preference: EvalReviewVoteRow["preference"]
  }): Promise<EvalReviewMutationResult>
  exportBundle(input: { experimentId: string; batchId: string; password: string }): Promise<string>
  importBundle(input: {
    experimentId: string
    batchId: string
    text: string
    password: string
  }): Promise<EvalReviewMutationResult>
  adjudicate(input: {
    experimentId: string
    batchId: string
    pairId: string
    adjudicatorId: string
    decision: EvalAdjudicationRow["decision"]
    reasoning?: string
  }): Promise<EvalReviewMutationResult>
  refreshRecommendation(input: {
    experimentId: string
    batchId: string
  }): Promise<EvalReviewMutationResult>
}

/** Account/target-scoped use cases. No artifact key or database row escapes to UI. */
export function createEvalReviewService(options: {
  artifactKey: Uint8Array
  assertActive(): void
  db?: ReturnType<typeof getDb>
}): EvalReviewService {
  const scope: EvalFinalizationScope = {
    db: options.db ?? getDb(),
    assertActive: options.assertActive,
  }
  const { db, assertActive } = scope
  const artifactKey = options.artifactKey
  assertActive()

  async function requireBatch(experimentId: string, batchId: string) {
    assertActive()
    const batch = await db.evalReviewBatches.get(batchId)
    assertActive()
    if (!batch || batch.experimentId !== experimentId)
      throw new Error("Review batch does not match the selected experiment")
    return batch
  }

  let cached:
    | {
        id: string
        assignments: BlindPublicAssignment[]
        pairs: Map<string, BlindPublicAssignment>
      }
    | undefined
  async function assignmentsFor(experimentId: string, batchId: string) {
    const batch = await requireBatch(experimentId, batchId)
    await assertReviewAccess(batch, artifactKey, scope)
    if (cached?.id === batch.id) return cached
    if (!batch.encryptedAssignments) throw new Error("Review assignments are unavailable")
    const assignments = await decryptEvalArtifact<BlindPublicAssignment[]>(
      artifactKey,
      batch.encryptedAssignments
    )
    assertActive()
    cached = {
      id: batch.id,
      assignments,
      pairs: new Map(assignments.map((item) => [item.pairId, item])),
    }
    return cached
  }

  async function snapshot(experimentId: string, batchId: string): Promise<EvalReviewSnapshot> {
    const opened = await assignmentsFor(experimentId, batchId)
    const votes = await db.evalReviewVotes.where("batchId").equals(batchId).toArray()
    const batch = await requireBatch(experimentId, batchId)
    return {
      batchId,
      recommendationPending: (batch.reviewRevision ?? 0) > (batch.recommendationRevision ?? 0),
      assignments: opened.assignments,
      votes: votes.map(({ id, pairId, reviewerId, preference }) => ({
        id,
        pairId,
        reviewerId,
        preference,
      })),
      agreement: reviewAgreement(votes),
    }
  }

  async function mutationResult(
    experimentId: string,
    batchId: string
  ): Promise<EvalReviewMutationResult> {
    const batch = await requireBatch(experimentId, batchId)
    const revision = batch.reviewRevision ?? 0
    try {
      const change = await refreshEvalRecommendationAfterReview(experimentId, artifactKey, scope, {
        batchId,
        revision,
      })
      assertActive()
      const applied = await db.transaction("rw", db.evalReviewBatches, async () => {
        assertActive()
        const latest = await db.evalReviewBatches.get(batchId)
        assertActive()
        if (!latest || (latest.reviewRevision ?? 0) !== revision) return false
        await db.evalReviewBatches.update(batchId, { recommendationRevision: revision })
        assertActive()
        return true
      })
      if (!applied)
        return {
          snapshot: { ...(await snapshot(experimentId, batchId)), recommendationPending: true },
          recommendation: {
            status: "pending",
            message: "Review changed while recommendations were refreshed",
          },
        }
      const current = await snapshot(experimentId, batchId)
      return {
        snapshot: current,
        recommendation: current.recommendationPending
          ? {
              status: "pending",
              message: "Review changed while recommendations were refreshed",
            }
          : { status: change ?? "updated" },
      }
    } catch (cause) {
      assertActive()
      return {
        snapshot: { ...(await snapshot(experimentId, batchId)), recommendationPending: true },
        recommendation: {
          status: "pending",
          message: cause instanceof Error ? cause.message : String(cause),
        },
      }
    }
  }

  async function requirePair(
    experimentId: string,
    batchId: string,
    pairId: string,
    decision: string
  ) {
    const current = await assignmentsFor(experimentId, batchId)
    const pair = current.pairs.get(pairId)
    if (!pair) throw new Error("Review pair is unavailable")
    if (pair.unjudgeable && decision !== "abstain" && decision !== "exclude")
      throw new Error("Required review context is unavailable")
  }

  return {
    scopeId: crypto.randomUUID(),
    async load({ experimentId }) {
      assertActive()
      const batches = await db.evalReviewBatches
        .where("experimentId")
        .equals(experimentId)
        .toArray()
      assertActive()
      const latest = batches.sort((left, right) => right.createdAt - left.createdAt)[0]
      return latest ? snapshot(experimentId, latest.id) : null
    },
    async open({ experimentId, cases, seed }) {
      assertActive()
      const { personalEvalCaseForRun } = await import("./service")
      const approved = await Promise.all(
        cases.map(async (item) => ({
          ...item,
          case: await personalEvalCaseForRun(item.case),
        }))
      )
      assertActive()
      const sources = new Map<string, EvalCase>()
      for (const { case: row } of approved) {
        if (row.capability === "withheld" || sources.has(row.id)) continue
        if (
          row.sourceTraceId ||
          row.source === "real-trace" ||
          row.metadata?.personalMarks ||
          "personalMarks" in row
        ) {
          sources.set(row.id, {
            id: row.id,
            sourceTraceId: row.sourceTraceId,
            source: row.source,
            datasetId: row.datasetId,
            capability: row.capability,
            input: row.input,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            metadata: { personalMarks: row.metadata?.personalMarks },
            ...("personalMarks" in row ? { personalMarks: row.personalMarks } : {}),
          })
        }
      }
      const batch = await createBlindReviewBatch(
        {
          experimentId,
          pairs: buildBlindReviewPairs(approved),
          seed,
          artifactKey,
          reviewSources: [...sources.values()],
        },
        scope,
        true
      )
      return snapshot(experimentId, batch.id)
    },
    async vote({ experimentId, batchId, pairId, reviewerId, preference }) {
      const reviewer = reviewerId.trim()
      if (!reviewer || !["a", "b", "tie", "abstain"].includes(preference))
        throw new TypeError("A valid reviewer and preference are required")
      await requirePair(experimentId, batchId, pairId, preference)
      const id = await digest([batchId, pairId, reviewer])
      assertActive()
      await db.transaction(
        "rw",
        [db.evalReviewVotes, db.evalReviewBatches, db.evalRecommendations],
        async () => {
          assertActive()
          const previous = await db.evalReviewVotes
            .where("[batchId+pairId]")
            .equals([batchId, pairId])
            .filter((vote) => vote.reviewerId === reviewer)
            .first()
          assertActive()
          if (previous?.preference === preference) return
          await db.evalReviewVotes.put({
            id: previous?.id ?? id,
            batchId,
            experimentId,
            pairId,
            reviewerId: reviewer,
            preference,
            rubric: {},
            createdAt: Date.now(),
          })
          await advanceReviewRevision(scope, batchId)
          assertActive()
        }
      )
      return mutationResult(experimentId, batchId)
    },
    async exportBundle({ experimentId, batchId, password }) {
      if (!password) throw new TypeError("A review bundle password is required")
      await requireBatch(experimentId, batchId)
      const votes = await db.evalReviewVotes.where("batchId").equals(batchId).toArray()
      assertActive()
      const bundle = await createEvalReviewBundle(batchId, artifactKey, votes, password, scope)
      return JSON.stringify(bundle, null, 2)
    },
    async importBundle({ experimentId, batchId, text, password }) {
      if (!password) throw new TypeError("A review bundle password is required")
      await requireBatch(experimentId, batchId)
      await importEvalReviewBundle(JSON.parse(text) as EvalReviewBundle, password, scope, {
        experimentId,
        batchId,
      })
      return mutationResult(experimentId, batchId)
    },
    async adjudicate({ experimentId, batchId, pairId, adjudicatorId, decision, reasoning }) {
      const adjudicator = adjudicatorId.trim()
      if (!adjudicator || !["a", "b", "tie", "exclude"].includes(decision))
        throw new TypeError("A valid adjudicator and decision are required")
      await requirePair(experimentId, batchId, pairId, decision)
      const id = await digest([batchId, pairId, adjudicator, decision, reasoning?.trim() ?? ""])
      assertActive()
      await adjudicateEvalReview(
        {
          batchId,
          pairId,
          adjudicatorId: adjudicator,
          decision,
          reasoning: reasoning?.trim() || undefined,
          artifactKey,
        },
        scope,
        id
      )
      return mutationResult(experimentId, batchId)
    },
    refreshRecommendation: ({ experimentId, batchId }) => mutationResult(experimentId, batchId),
  }
}
