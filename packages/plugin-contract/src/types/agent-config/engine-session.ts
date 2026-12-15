/**
 * The engine's own conversation a thread resumes (ADR-0268 §9).
 *
 * Dexie `sessions` / `messages` is the one truth about a thread. The engine
 * that runs a turn keeps its own working memory beside it: the Claude Agent
 * SDK's JSONL transcript, the Cognia loop's retained conversation, a Codex
 * thread, a gateway task. `engineSession` is the one pointer to it, and the
 * transcript fence that tells a stale engine apart from a current one.
 *
 * One pointer, one owner: when a turn runs on another engine, that engine's
 * conversation replaces the pointer, and switching back starts the first
 * engine fresh from the Dexie transcript instead of resuming a conversation
 * that never saw the turns in between. Gateway tasks are the one exception:
 * their native history is managed state the row must still name (to resume a
 * binding and to delete it with the row), so their links are kept in
 * `retained`.
 *
 * Every field is local to the device that ran the engine (account sync marks
 * the column `local`) and none is indexed.
 */
export interface EngineSession {
  /**
   * The engine that owns `nativeId` / `forkFrom`: one of the sidecar's two
   * rails, or an external agent (a local configuration or a paired Host's).
   */
  engine?: EngineSessionEngine
  /** The external agent's id (local agent id or Host configuration id); `external` only. */
  agentId?: string
  /** The engine's own conversation id: SDK session id, Codex thread id, gateway task link. */
  nativeId?: string
  /**
   * A sidecar conversation the next turn forks instead of resuming (a branch
   * taken at the tail). Recording the fork's own `nativeId` clears it.
   */
  forkFrom?: string
  /** Where a sidecar rail keeps `nativeId` / `forkFrom`; never Host credentials. */
  storage?: EngineSessionStorage
  /** The personal-visibility identity the native conversation was built under. */
  personalVisibilityDigest?: string
  /**
   * Gateway task links kept after the pointer moved off them, newest last,
   * bounded per agent. A switch back to the same binding resumes its task;
   * deleting the row deletes them. Never copied onto a branch.
   */
  retained?: EngineSessionLink[]
  /**
   * Transcript generation. A runtime frame or write stamped with another
   * generation is stale. Survives engine switches: it fences the transcript,
   * not one engine.
   */
  generation?: string
  /**
   * Set by a destructive transcript edit (the same id as `generation`) until
   * the engine rebuilds its conversation from the surviving transcript.
   */
  invalidated?: string
  /**
   * Native conversations a rewind may cut in place (ADR-0268 P2.5), newest
   * last, bounded. Each began on an empty thread or as such a cut, never from
   * a text hand-over, so at every reply recorded from it the engine held
   * exactly the transcript up to that reply. An edit or a regenerate then
   * continues the conversation that wrote the last kept reply, cut right after
   * it, instead of replaying the earlier turns as text. A destructive
   * transcript edit clears the list; the rewind's own fence keeps it.
   */
  rewindable?: string[]
}

/** `claude-agent-sdk` is Claude Code; `ai-sdk` is Cognia's own loop. */
export type EngineSessionEngine = import("./runtime-ref").BuiltinEngine | "external"

export interface EngineSessionStorage {
  /**
   * `memory` lives only in the sidecar process that ran the conversation (an
   * incognito CLI session); it can be continued by that process, never resumed
   * after it exits.
   */
  backend: "filesystem" | "host-sqlite" | "memory"
  workspace?: string | null
}

/** One external agent conversation, as the pointer or a retained gateway task. */
export interface EngineSessionLink {
  agentId: string
  nativeId: string
  personalVisibilityDigest?: string
}
