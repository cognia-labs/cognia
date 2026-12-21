import { registerHeadlessRuntime } from "../registry"

registerHeadlessRuntime({
  name: "memory-job-worker",
  criticality: "optional",
  hosts: ["brain"],
  start: async () => {
    const { startMemoryJobWorker } = await import("@/lib/memory/lifecycle/job-worker")
    return startMemoryJobWorker({ workerId: "headless-memory-job-worker" })
  },
})
