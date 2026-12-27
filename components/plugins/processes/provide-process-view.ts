import { provideProcessView } from "@/lib/plugin/persistent-processes/host-view"

// Loaded when a plugin renders it: most plugins never do.
provideProcessView(() =>
  import("./persistent-process-view").then((module) => ({ default: module.PersistentProcessView }))
)
