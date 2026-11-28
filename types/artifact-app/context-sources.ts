/** What the `artifact-app.installed` context section reports (ADR-0261 §10): the installed Artifacts it described. */
declare module "@/lib/modules/manifest-types" {
  interface ContextSourcesMap {
    "artifact-app.installed": string[]
  }
}

export {}
