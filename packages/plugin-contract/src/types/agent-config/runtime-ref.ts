/**
 * What runs a thread's next turn (ADR-0268 §9).
 *
 * A thread is engine, model, effort and permission. The engine is chosen, never
 * derived from the model's provider: picking a model on Claude Code does not
 * move the thread to the Cognia loop, and the conversation each engine keeps
 * (`ChatSession.engineSession`) is not thrown away by a model change.
 */

/**
 * The two engines the bundled sidecar runs. `claude-agent-sdk` is Claude Code
 * through its Agent SDK; `ai-sdk` is Cognia's own agent loop.
 */
export type BuiltinEngine = "claude-agent-sdk" | "ai-sdk"

/**
 * One selectable lane: a sidecar engine, a locally configured external agent
 * (Codex, Claude Code CLI over ACP, Gemini CLI, ...), or a configuration the
 * paired Host owns.
 */
export type AgentRuntimeRef =
  | { kind: "builtin"; engine: BuiltinEngine }
  | { kind: "external"; agentId: string }
  | {
      kind: "host"
      configId: string
      /**
       * Captured when the row is picked. The Host admits the run against it,
       * so a configuration edited between the pick and the send is refused
       * rather than run quietly.
       */
      revision: string
      lifecycleGeneration: number
      /**
       * Cached label, never sent anywhere. The Host resolves what actually runs
       * from the stamp above; the label covers the frames before the Host's
       * configuration list loads after a reload.
       */
      name?: string
    }
