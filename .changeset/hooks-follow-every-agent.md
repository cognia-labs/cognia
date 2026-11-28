---
"cognia-next": minor
---

Hooks now see the same lifecycle on every agent. An external agent's session reports `SessionStart` once and `SessionEnd` when it really ends, each turn ends in `Stop` (or `StopFailure` with the reason), and the payload says whether the agent reported the event or Cognia did. A hook result an agent can only report, not enforce, shows as "observed only" in the chat. Tool events carry a `tool_kind` (`execute`, `edit`, `read`, …), and a hook group can select by it with `toolKinds`, so the built-in command check now guards the shell of every agent, not only Claude's `Bash`. Subagents Cognia dispatches report `SubagentStart` and `SubagentStop` on every route, including external agents and runs that fail. Worktrees added or removed from a paired device run their `WorktreeCreate` / `WorktreeRemove` hooks on the Host.
