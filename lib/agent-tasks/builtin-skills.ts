// The task board's built-in skill family (ADR-0288 §13), contributed through
// the module's manifest so the skill tier never imports the board itself.

import "@/lib/skills/built-in/agent-tasks"

export const builtInSkillFamilies: readonly string[] = ["agent_task"]
