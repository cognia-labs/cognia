import { defineHostModule } from "@/lib/modules/define"

// Agent tasks (ADR-0220, ADR-0288): the task board's rules and the runtime
// that hands its tasks to the Scheduler. The rows and their transactions stay
// in the data layer (`lib/db/agent-tasks.ts`).
export default defineHostModule({
  id: "agent-tasks",
  kind: "module",
  stage: "stable",
  acceptance: { realSmoke: "pending" },
  dependsOn: ["automation", "board", "issues", "skill-recorder"],
  // The runtime every start goes through, the one door for a person's gesture,
  // what an assistant can ask of a task, and the board's own rules, which its
  // page draws.
  api: [
    "lib/agent-tasks/board-model.ts",
    "lib/agent-tasks/dispatch.ts",
    "lib/agent-tasks/runtime.ts",
    "lib/agent-tasks/state-machine.ts",
    "lib/agent-tasks/supervise.ts",
    "lib/agent-tasks/takeover.ts",
    "lib/agent-tasks/task-window.ts",
  ],
  owns: ["lib/skills/built-in/agent-tasks/"],
  // How an assistant supervises the work it handed out.
  builtinSkills: { load: () => import("./builtin-skills") },
})
