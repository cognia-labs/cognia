import { resolveBuiltinSkillIdentity } from "./built-in-catalog"

/** Why a skill somebody chose for a run cannot be given to it. */
export type ChosenSkillRefusalReason =
  /** No skill, plugin skill or built-in answers to this id on this host. */
  | "not_found"
  /** Switched off in the library, for this workspace, or for this conversation. */
  | "disabled"
  /** A grant removes it, or the run's authority does not include it. */
  | "not_permitted"
  /** Recorded from a history this run may not read. */
  | "private"
  /** Hosted by Anthropic; the local engines have no way to attach it. */
  | "managed"
  /** Its files are missing, or are on another machine. */
  | "unreadable"
  /** A built-in whose tools or context this run does not have. */
  | "unavailable"
  /** It only works through the load tool, which this run does not offer. */
  | "no_loader"
  /** This mode or agent runs on its own prompt and takes no skills. */
  | "prompt_replaced"

export interface RefusedSkill {
  /** The id as it was chosen. */
  id: string
  name?: string
  reason: ChosenSkillRefusalReason
  /** What exactly is missing, when the reason alone does not say. */
  detail?: string
}

const REASON_TEXT: Readonly<Record<ChosenSkillRefusalReason, string>> = {
  not_found: "it does not exist here",
  disabled: "it is turned off",
  not_permitted: "this run is not permitted to use it",
  private: "it was recorded from a private conversation",
  managed: "it is hosted by Anthropic and cannot be attached to a local run",
  unreadable: "its files cannot be read on this device",
  unavailable: "this run lacks something it needs",
  no_loader: "this run has no tool to load it with",
  prompt_replaced: "this mode runs on its own prompt and takes no skills",
}

/** A run stopped before any model call because a chosen skill cannot reach it. */
export class ChosenSkillError extends Error {
  readonly code = "chosen_skill_undeliverable"
  readonly retryable = false

  constructor(readonly skills: readonly RefusedSkill[]) {
    super(
      `The run was not started: ${skills
        .map(
          (skill) =>
            `skill "${skill.name ?? skill.id}" cannot be used: ${skill.detail ?? REASON_TEXT[skill.reason]}`
        )
        .join("; ")}.`
    )
    this.name = "ChosenSkillError"
  }
}

const keyOf = (id: string): string => resolveBuiltinSkillIdentity(id)?.bundleId ?? id

/**
 * The skills somebody named for one run: picked in the composer, attached to a
 * scheduled task, listed by a workflow or Playbook step, or on trial.
 *
 * Each has to reach the model as its full body, or as a catalog row together
 * with a loader that serves it. Every path that delivers one says so here, and
 * `assertDelivered` refuses the run over any that none did: a path that forgets
 * to report stops the run instead of silently running without the skill.
 */
export class ChosenSkills {
  private readonly entries = new Map<
    string,
    Partial<RefusedSkill> & { id: string; delivered: boolean }
  >()

  constructor(ids: Iterable<string>) {
    for (const id of ids) {
      if (!this.entries.has(keyOf(id))) this.entries.set(keyOf(id), { id, delivered: false })
    }
  }

  get ids(): string[] {
    return [...this.entries.values()].map((entry) => entry.id)
  }

  /** Neither delivered nor refused for a known reason. */
  get unexplained(): string[] {
    return [...this.entries.values()].flatMap((entry) =>
      entry.delivered || entry.reason ? [] : [entry.id]
    )
  }

  has(id: string): boolean {
    return this.entries.has(keyOf(id))
  }

  deliver(id: string): void {
    const entry = this.entries.get(keyOf(id))
    if (entry) entry.delivered = true
  }

  refuse(
    id: string,
    reason: ChosenSkillRefusalReason,
    about: Pick<RefusedSkill, "name" | "detail"> = {}
  ): void {
    const entry = this.entries.get(keyOf(id))
    if (entry) Object.assign(entry, { reason, ...about, delivered: false })
  }

  refuseAll(reason: ChosenSkillRefusalReason): void {
    for (const id of this.ids) this.refuse(id, reason)
  }

  assertDelivered(): void {
    const refused = [...this.entries.values()].flatMap(
      ({ delivered, reason = "not_found", ...skill }) => (delivered ? [] : [{ ...skill, reason }])
    )
    if (refused.length > 0) throw new ChosenSkillError(refused)
  }
}
