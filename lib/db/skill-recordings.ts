/**
 * Provenance for a generated Skill: which recording it came from, what the user
 * decided during review, and which model wrote it.
 *
 * **The row deliberately does not hold the capture.** The trace and every frame
 * live in the native bundle, addressed by `bundleId`; this row holds the
 * user's *edits over* that capture plus counts. Three consequences, all wanted:
 *
 * - A saved source version is immutable. Re-opening it replays `edits` over an
 *   untouched bundle, so nothing can silently rewrite what was captured, and
 *   "duplicate as a new editable version" is just a second row over the same
 *   bundle.
 * - IndexedDB stays small. A 400-step recording is hundreds of megabytes of
 *   PNG; putting that in Dexie would make the database unopenable long before
 *   it made the feature useful.
 * - Deleting the bundle is a separate, explicit act from deleting the row —
 *   which is what lets the skill-delete dialog ask.
 *
 * **Device-local by construction.** This table appears in none of the
 * backup/sync/export allow-lists, and `skill-recordings.test.ts` asserts that
 * rather than leaving it to be noticed. A recording is a video of the user's
 * screen in all but name; it does not leave the machine it was made on.
 */

import { getDb } from "./schema"
import type { GeneratedDraft, GenerationProvenance } from "@/lib/skills/recording/state-machine"
import type { StepEdits } from "@/lib/skills/recording/step-model"
import type { AssetId, InterruptReason, RecordingId } from "@/lib/skills/recording/types"

export type SkillRecordingStatus = "recording" | "captured" | "drafting" | "saved" | "interrupted"

export type SkillRecordingSource =
  { kind: "session"; sessionId: string } | { kind: "run"; runId: string; sessionId?: string }

export interface SkillRecordingRow {
  id: RecordingId
  /** Set once the recording is promoted to a Skill. Indexed for the detail tab. */
  skillId?: string
  status: SkillRecordingStatus
  /** The native bundle. Same value as `id` for a first-generation recording. */
  bundleId: RecordingId
  /** Conversation/run provenance. Content is stored only as a redacted edit timeline. */
  source?: SkillRecordingSource
  /** The user's review edits, replayable over the bundle's captured steps. */
  edits: StepEdits
  /** Counts the changes to the timeline. `generation.revision` is compared with it. */
  revision?: number
  /** Frames the user chose to attach, by opaque asset id. */
  selectedAssetIds: AssetId[]
  draft?: GeneratedDraft
  generation?: GenerationProvenance
  /** Counts, so the versions list renders without loading the bundle. */
  stepCount: number
  includedCount: number
  bundleBytes: number
  interrupt?: { reason: InterruptReason; at: number }
  /** Monotonic per skill. Drives "Version 3" in the versions list. */
  versionNumber: number
  createdAt: number
  updatedAt: number
}

function now(): number {
  return Date.now()
}

export interface SkillRecordingDraftInput {
  id: RecordingId
  bundleId?: RecordingId
  skillId?: string
  status?: SkillRecordingStatus
  edits?: StepEdits
  selectedAssetIds?: AssetId[]
  versionNumber?: number
  source?: SkillRecordingSource
}

export async function createRecording(input: SkillRecordingDraftInput): Promise<SkillRecordingRow> {
  const ts = now()
  const row: SkillRecordingRow = {
    id: input.id,
    bundleId: input.bundleId ?? input.id,
    skillId: input.skillId,
    status: input.status ?? "recording",
    edits: input.edits ?? { bySeq: {}, manual: [] },
    selectedAssetIds: input.selectedAssetIds ?? [],
    stepCount: 0,
    includedCount: 0,
    bundleBytes: 0,
    versionNumber: input.versionNumber ?? 1,
    ...(input.source ? { source: input.source } : {}),
    createdAt: ts,
    updatedAt: ts,
  }
  await getDb().skillRecordings.put(row)
  return row
}

export async function getRecording(id: RecordingId): Promise<SkillRecordingRow | undefined> {
  return getDb().skillRecordings.get(id)
}

/** Every version of one skill, newest first. */
export async function listRecordingsForSkill(skillId: string): Promise<SkillRecordingRow[]> {
  const rows = await getDb()
    .skillRecordings.where("[skillId+createdAt]")
    .between([skillId, 0], [skillId, Infinity])
    .toArray()
  return rows.reverse()
}

/** Where each of these skills was recorded from, in one read. */
export async function listSkillRecordingSources(
  skillIds: readonly string[]
): Promise<Map<string, SkillRecordingSource | undefined>> {
  const rows = await getDb()
    .skillRecordings.where("skillId")
    .anyOf([...skillIds])
    .toArray()
  const sources = new Map<string, SkillRecordingSource | undefined>()
  for (const row of rows) {
    if (row.skillId && !sources.has(row.skillId)) sources.set(row.skillId, row.source)
  }
  return sources
}

/** Every recording on this device, whatever became of it. */
export async function listRecordings(): Promise<SkillRecordingRow[]> {
  return getDb().skillRecordings.toArray()
}

/**
 * Merge a patch into a row.
 *
 * `updatedAt` is stamped here rather than by callers so it cannot depend on
 * which code path wrote last.
 */
export async function checkpointRecording(
  id: RecordingId,
  patch: Partial<Omit<SkillRecordingRow, "id" | "createdAt">>,
  db = getDb()
): Promise<void> {
  const updated = await db.skillRecordings.update(id, { ...patch, updatedAt: now() })
  if (updated !== 1) throw new Error("Recording not found")
}

/**
 * Delete a row, and optionally the bundle behind it.
 *
 * Two separate decisions on purpose: a user removing a skill may well want to
 * keep the recording to make another one from, and destroying the only copy of
 * a capture is not something to infer.
 *
 * The row goes first. If the bundle then cannot be deleted this rejects, and the
 * recorder still lists the bundle, so the user can try again there.
 */
export async function deleteRecording(
  id: RecordingId,
  options: { deleteBundle?: boolean } = {}
): Promise<void> {
  const row = await getRecording(id)
  await getDb().skillRecordings.delete(id)
  if (!options.deleteBundle || row?.source) return
  // A crash can leave a bundle nobody wrote a row for. It has its own id.
  const bundleId = row?.bundleId ?? id
  // Other rows may reference the same bundle (a duplicated version). Only the
  // last reference may destroy it.
  const remaining = await getDb()
    .skillRecordings.filter((other) => other.bundleId === bundleId)
    .count()
  if (remaining > 0) return
  const { recordDeleteBundle } = await import("@/lib/skills/recording/recorder-client")
  await recordDeleteBundle(bundleId)
}

/**
 * Fork an existing version into a new editable one over the same bundle.
 *
 * This is what makes saved source versions immutable: editing never rewrites the
 * row that produced a saved skill, it creates a successor.
 */
export async function duplicateRecording(id: RecordingId): Promise<SkillRecordingRow | null> {
  const source = await getRecording(id)
  if (!source) return null
  const siblings = source.skillId ? await listRecordingsForSkill(source.skillId) : [source]
  const versionNumber = siblings.reduce((max, row) => Math.max(max, row.versionNumber), 0) + 1
  const ts = now()
  const row: SkillRecordingRow = {
    ...source,
    id: crypto.randomUUID(),
    // Same bundle: the capture is shared, only the edits over it diverge.
    bundleId: source.bundleId,
    status: "drafting",
    versionNumber,
    createdAt: ts,
    updatedAt: ts,
  }
  await getDb().skillRecordings.put(row)
  return row
}

/**
 * How many recorded versions a skill has.
 *
 * A count rather than a list because the detail panel only needs to decide
 * whether to offer the Recordings tab — loading every row (each carrying its
 * edits and draft) on every skill selection would be pure waste.
 */
export async function countRecordingsForSkill(skillId: string): Promise<number> {
  return getDb()
    .skillRecordings.where("[skillId+createdAt]")
    .between([skillId, 0], [skillId, Infinity])
    .count()
}
