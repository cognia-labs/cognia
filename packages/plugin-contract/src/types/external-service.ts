export type ExternalServiceSurface = "chat" | "workflow" | "inbox"
export type ExternalServiceRisk = "read" | "write" | "destructive"
export type ExternalCapabilityKind =
  "tool" | "action" | "resource" | "prompt" | "event" | "task" | "ui"

export type JsonSchema = Record<string, unknown>

export interface ExternalCapability {
  pluginId: string
  serviceId: string
  providerId: string
  capabilityId: string
  /** Stable semantic identity required before two providers may substitute for one another. */
  operationId?: string
  kind: ExternalCapabilityKind
  risk: ExternalServiceRisk
  /** False means the host assigned fail-closed defaults to an undisclosed capability. */
  policyKnown?: boolean
  inputSchema?: JsonSchema
  outputSchema?: JsonSchema
  /** Host-extracted resource identifiers used to constrain durable grants. */
  scopeSelectors?: Array<{ kind: string; jsonPointer: string }>
  surfaces: ExternalServiceSurface[]
}

export type ServiceConnectionStatus =
  "pending" | "connected" | "needs-auth" | "degraded" | "suspended" | "blocked"

/** The browsers that can open a site's own profile. */
export type BrowserSiteBackend = "local-chromium" | "remote-chromium"

/** How a site's sign-in was confirmed, so that it can be confirmed the same way again. */
export interface BrowserSiteReadiness {
  /** The browser that holds the sign-in. The two do not share profile data. */
  backend: BrowserSiteBackend
  /** The page that was reached: origin and path only. */
  url: string
  /**
   * `login-redirect`: the login page sends a signed-in visitor away.
   * `page`: `url` opens without asking for a sign-in.
   */
  proof: "login-redirect" | "page"
  checkedAt: string
}

export type ServiceConnectionProviderRef =
  | { kind: "mcp"; serverId: string }
  | {
      kind: "integration"
      accountId: string
      /** Host projection binding; stale projections cannot authorize a rebound account. */
      authConnectionRef?: string
    }
  | { kind: "openapi"; accountId: string; importId: string }
  | {
      kind: "browser"
      profileId: string
      workspaceId: string
      allowedDomains: string[]
      loginStartUrl?: string
      allowUploads: boolean
      /** The project whose chats and workflows use this site with the profile's sign-in. */
      projectId?: string
      /** Set once a check has seen the profile reach the site, never by the user's word alone. */
      readiness?: BrowserSiteReadiness
    }

export interface ServiceConnection {
  id: string
  pluginId?: string
  serviceId: string
  providerId: string
  runtimeTargetId: string
  accountLabel?: string
  status: ServiceConnectionStatus
  providerFingerprint: string
  providerRef: ServiceConnectionProviderRef
  enabledSurfaces: ExternalServiceSurface[]
  suspendedFromStatus?: Exclude<ServiceConnectionStatus, "suspended">
  suspendedBy?: "user" | "plugin" | "both"
  createdAt: string
  updatedAt: string
}

export interface CapabilityGrantResourceScope {
  kind: string
  values: string[]
}

export interface CapabilityGrant {
  id: string
  connectionId: string
  /** Business plugin authorized by this grant (ADR-0246 §1); absent on legacy own-account grants. */
  consumerPluginId?: string
  /** Auth connection revision at issuance; never covers a later revision. Absent on legacy grants. */
  connectionRevision?: number
  providerFingerprint: string
  operationPatterns: string[]
  accountId?: string
  resourceScopes?: CapabilityGrantResourceScope[]
  workflowId?: string
  sessionId?: string
  /** Destructive operations never inherit an ordinary write grant. */
  allowDestructive?: boolean
  expiresAt?: string
  createdAt: string
  updatedAt: string
}

/** What the person settled about one operation of an imported API. */
export interface OpenApiOperationReview {
  risk: ExternalServiceRisk
  idempotency?: "required" | "supported" | "none"
  /** Left out at review: the operation is neither offered nor callable. */
  disabled?: true
}

export interface OpenApiImportRow {
  id: string
  pluginId?: string
  serviceId: string
  providerId: string
  label: string
  sourceKind: "url" | "file" | "plugin"
  sourceUrl?: string
  /** Original JSON/YAML. Credentials are never accepted in this document. */
  document: string
  /** Reviewed external `$ref` documents, keyed by absolute URL without fragments. */
  externalDocuments?: Record<string, string>
  documentFingerprint: string
  approvedOrigins: string[]
  approvedExternalRefOrigins: string[]
  /** The document server calls go to, where an operation does not name its own. */
  serverUrl?: string
  /** What relative server addresses are read against, for a document without an address. */
  serverBaseUrl?: string
  /** Values for the variables in the server addresses. */
  serverVariables?: Record<string, string>
  /** The review, by operation id. An operation it does not name is not callable. */
  operations: Record<string, OpenApiOperationReview>
  trust: "trusted" | "untrusted" | "blocked"
  createdAt: string
  updatedAt: string
}
