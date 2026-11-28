// The `artifact-installs` capability port (ADR-0261 §1, §7; ADR-0250 §14):
// which Artifacts are installed as Artifact Apps on this device, and the
// actions other modules need around them. The `artifact-app` module provides
// it. The `artifact` module and every deletion path ask through it instead of
// importing `lib/artifact-app/`, because `artifact-app` depends on `artifact`.
// With no provider, nothing is installed and nothing is protected.

/** One installed app, as a deletion prompt names it. */
export interface InstalledArtifactRef {
  installId: string
  artifactId: string
  displayName: string
  sessionId: string
  projectId?: string
}

/** Which installs a deletion would reach. Every field narrows by union. */
export interface ArtifactInstallsQuery {
  artifactIds?: readonly string[]
  sessionIds?: readonly string[]
  projectId?: string
}

export interface ArtifactInstallsPort {
  /**
   * The Artifacts with an Install on this device, for the synchronous
   * deletion guards in the artifact store. `null` until the account
   * database has been read; callers treat that as "unknown" and keep.
   */
  protectedArtifactIds(): ReadonlySet<string> | null
  /** Called whenever the installed set changes. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void
  /** The installs whose sources a deletion would remove. */
  findInstalls(query: ArtifactInstallsQuery): Promise<InstalledArtifactRef[]>
  /**
   * Uninstall these apps (OS entry, data, snapshots) because the user chose
   * to delete their sources too. Resolves once they no longer protect them.
   */
  uninstallForDeletion(installIds: readonly string[]): Promise<void>
  /**
   * The agent asked to delete an installed Artifact: ask the user, and
   * uninstall the app if they agree. `kept` when they refuse, or when no
   * window can ask (a headless host never deletes an installed app).
   */
  confirmAgentDeletion(artifactId: string): Promise<"uninstalled" | "kept">
  /** Open the publish confirmation for an installed Artifact. */
  requestPublish(artifactId: string): void
  /**
   * Whether this Artifact's app can take a new publication here: it is
   * installed and settled, and this build, platform and runtime target offer
   * Artifact Apps. Synchronous, from the same view as `protectedArtifactIds`.
   */
  canPublish(artifactId: string): boolean
  /**
   * The review just applied a proposal that took the source from version
   * `fromVersion` to `toVersion`. When the app ran exactly `fromVersion`, the
   * review showed the person the whole change, so it is published at once
   * (`published`). Otherwise — other unpublished edits, or the publish was
   * refused — the publish confirmation opens so they see what ships
   * (`dialog`).
   */
  publishReviewed(
    artifactId: string,
    fromVersion: number,
    toVersion: number
  ): Promise<"published" | "dialog">
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "artifact-installs": ArtifactInstallsPort
  }
}
