import "fake-indexeddb/auto"

import { CogniaDB } from "@/lib/db/schema"
import { hostModules } from "@/lib/modules/registry"
import {
  ACCOUNT_SYNC_TABLES,
  COMPANION_SYNC_DELETE_STRATEGY,
  COMPANION_SYNC_PROTOCOL_TABLE_NAMES,
  COMPANION_SYNC_TABLES,
  SYNC_TABLE_SOURCES,
  companionSyncTablesForSources,
  CORE_TABLE_NAMES,
  DATA_TABLE_CATALOG,
  PORTABLE_BACKUP_BINDINGS,
  PORTABLE_BACKUP_TABLES,
  centralRetentionExecutorIds,
  manifestTableOwner,
  policyForTable,
  tableNamesForCategory,
} from "./table-catalog"
import CONTENT_PROTECTION_BASELINE from "./content-protection-baseline.json"

describe("companion sync source names", () => {
  it("maps every protocol table to exactly one real Dexie source", () => {
    expect(Object.keys(SYNC_TABLE_SOURCES).sort()).toEqual(
      [...COMPANION_SYNC_PROTOCOL_TABLE_NAMES].sort()
    )
    expect(new Set(Object.values(SYNC_TABLE_SOURCES)).size).toBe(
      COMPANION_SYNC_PROTOCOL_TABLE_NAMES.length
    )
    for (const source of Object.values(SYNC_TABLE_SOURCES))
      expect(CORE_TABLE_NAMES).toContain(source)
  })

  it("resolves wire aliases and projections without inventing protocol tables", () => {
    expect(
      companionSyncTablesForSources([
        "chatGoals",
        "chatGoalEvents",
        "agentPlans",
        "agentPlanEvents",
        "messages",
        "chatGoals",
      ])
    ).toEqual(["messages", "goals", "goalEvents", "plans"])
    // Plan events have no standalone pull in the current protocol.
    expect(companionSyncTablesForSources(["agentPlanEvents", "unknown", "mcpServers"])).toEqual([])
    expect(companionSyncTablesForSources(["mcpServerSummaries"])).toEqual(["mcpServers"])
  })
})

describe("DataTableCatalog", () => {
  it("keeps shared execution credentials encrypted and device-local", () => {
    expect(policyForTable("sharedRunJournals")).toMatchObject({
      contentProtection: "encrypted-content",
      backupPolicy: { mode: "device-local" },
      syncPolicy: { mode: "none" },
    })
    expect(PORTABLE_BACKUP_TABLES.has("sharedRunJournals")).toBe(false)
    expect(COMPANION_SYNC_TABLES.has("sharedRunJournals")).toBe(false)
  })
  /**
   * Whether a table's rows are encrypted at rest must be a DECLARED answer.
   *
   * `contentProtection` is derived, and the last step of that derivation is a
   * substring match over the table name — so a new table holding user content
   * whose name misses the pattern would inherit `metadata-only` and ship in the
   * clear with every other gate green. Pinning the full map is what makes that
   * impossible: a new table fails here until someone writes down what it is,
   * and the classification shows up in the diff as a line a reviewer can see.
   *
   * Adding a table: run the catalog, add the entry to
   * `content-protection-baseline.json`. Changing an existing one from
   * `encrypted-content` to `metadata-only` is a data-exposure change — say why
   * in the commit.
   */
  it("pins the at-rest content protection of every table", () => {
    const actual = Object.fromEntries(
      [...DATA_TABLE_CATALOG]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((entry) => [entry.name, entry.contentProtection])
    )

    expect(actual).toEqual(CONTENT_PROTECTION_BASELINE)
  })

  it("covers every static CogniaDB table exactly once", () => {
    const db = new CogniaDB("catalog-completeness", "catalog-test")
    const actual = db.tables.map((table) => table.name).sort()
    const catalog = DATA_TABLE_CATALOG.map((entry) => entry.name).sort()

    expect(catalog).toEqual(actual)
    expect(new Set(CORE_TABLE_NAMES).size).toBe(408)
    db.close()
  })

  it("declares complete lifecycle and performance policy for every table", () => {
    for (const entry of DATA_TABLE_CATALOG) {
      expect(entry.owner).not.toBe("")
      expect(["encrypted-content", "metadata-only", "secret-externalized"]).toContain(
        entry.contentProtection
      )
      expect(entry.backupPolicy.reason).not.toBe("")
      expect(entry.syncPolicy.reason).not.toBe("")
      expect(entry.retentionPolicy.reason).not.toBe("")
      expect(entry.deleteCascade.reason).not.toBe("")
      expect(entry.queryBudget.hotReadMaxMs).toBeGreaterThan(0)
      expect(entry.queryBudget.pageSize).toBeGreaterThan(0)
      if (entry.retentionPolicy.enforcement === "central") {
        expect(entry.retentionPolicy.executorId).not.toBe("")
      }
      if (
        entry.retentionPolicy.mode === "permanent" &&
        entry.name !== "managedDesktopDeletionOutbox"
      ) {
        expect(entry.retentionPolicy.enforcement).toBe("explicit-delete")
      }
    }
  })

  it("fails closed for unknown core tables and applies the plugin default", () => {
    expect(policyForTable("newUngovernedCoreTable")).toBeUndefined()
    expect(policyForTable("example-plugin:rows")).toMatchObject({
      owner: "example-plugin",
      accountScope: "plugin",
      backupPolicy: { mode: "device-local" },
      syncPolicy: { mode: "none" },
      cleanupPolicy: "protected",
    })
  })

  it("maps all 61 companion tables and makes governed other tables discoverable", () => {
    // ADR-0273 dropped the pet's remote-care companion mirror (5 tables):
    // the pet now runs only on the desktop and syncs nothing to a paired
    // device.
    expect(COMPANION_SYNC_TABLES.size).toBe(61)
    // Cognia Sites (ADR-0084): a paired client reads the Host's Sites
    // read-only. Build output and archive bytes stay on the Host, and a
    // deleted Site's rows leave with their tombstones.
    for (const table of [
      "siteProjects",
      "siteVersions",
      "siteEnvironmentRevisions",
      "siteDeployments",
      "siteOperations",
      "siteOperationEvents",
      "siteResources",
    ] as const) {
      expect(policyForTable(table)?.syncPolicy.mode).toBe("companion-readonly")
      expect(COMPANION_SYNC_DELETE_STRATEGY[table]).toBe("tombstoned")
    }
    for (const table of ["siteBuildLogs", "siteArtifacts"]) {
      expect(policyForTable(table)?.syncPolicy.mode).not.toBe("companion-readonly")
    }
    // Per-turn usage, so an org member's dashboard reads the Host's record of
    // the turns it ran for them. A deleted conversation tombstones its rows.
    expect(policyForTable("sessionUsage")?.syncPolicy.mode).toBe("companion-readonly")
    expect(COMPANION_SYNC_DELETE_STRATEGY.sessionUsage).toBe("tombstoned")
    // The goal event log, so a paired phone's goal detail, judge notes and
    // `/goal status` read the desktop's history. It leaves with its goal's
    // tombstone and is capped per goal on both sides, so it has none of its own.
    expect(policyForTable("chatGoalEvents")?.syncPolicy.mode).toBe("companion-readonly")
    expect(COMPANION_SYNC_PROTOCOL_TABLE_NAMES).toContain("goalEvents")
    expect(COMPANION_SYNC_DELETE_STRATEGY.goalEvents).toBe("retention-pruned")
    // The desktop pet (ADR-0273) does not sync to a paired device at all: it
    // runs only on the desktop, and nothing about its state, bindings or
    // appearance is exposed through the Companion data plane.
    for (const table of [
      "petState",
      "petCharacterBindings",
      "petModels",
      "petModelFiles",
      "petSpritePacks",
      "petMediaPackFiles",
      "petMediaPacks",
    ]) {
      expect(policyForTable(table)?.syncPolicy.mode).toBe("none")
      expect(COMPANION_SYNC_TABLES.has(table as never)).toBe(false)
    }
    // Conversation folders, so a paired device files its list into the Host's
    // sections. Writes travel back as `folder.*` HostState intents.
    expect(policyForTable("sessionFolders")?.syncPolicy.mode).toBe("companion-readonly")
    expect(policyForTable("workflowFolders")?.syncPolicy.mode).toBe("companion-readonly")
    // Saved chat templates. The mobile composer's `/` menu reads the local
    // Dexie, so before this the phone offered nothing there.
    expect(COMPANION_SYNC_TABLES.has("chatTemplates")).toBe(true)
    expect(policyForTable("chatTemplates")?.syncPolicy.mode).toBe("companion-readonly")
    expect(policyForTable("chatTemplates")?.contentProtection).toBe("encrypted-content")
    // The Inbox sidebar's host-only quintet: each is read by a surface the
    // thin client mounts, and each rendered empty until it had a handler.
    for (const table of [
      "connectorHeartbeats",
      "platformIdentities",
      "connectorCallbackBindings",
      "workflowDeployments",
      "executionRunBindings",
    ] as const) {
      expect(COMPANION_SYNC_TABLES.has(table)).toBe(true)
      expect(policyForTable(table)?.syncPolicy.mode).toBe("companion-readonly")
    }
    // The unread pointers the mobile Chat badge and Inbox dot count. They used
    // to count `inboundLedger`, which is host-only, so both read 0 on a phone.
    expect(COMPANION_SYNC_TABLES.has("sessionState")).toBe(true)
    // ADR-0131 inbox relay: drafts + outbound status projection are mirrored.
    expect(COMPANION_SYNC_TABLES.has("connectorDrafts")).toBe(true)
    expect(COMPANION_SYNC_TABLES.has("outboundQueue")).toBe(true)
    expect(policyForTable("outboundQueue")?.syncPolicy.mode).not.toBe("none")
    expect(policyForTable("connectorDrafts")?.syncPolicy.mode).not.toBe("none")
    expect(tableNamesForCategory("telemetry")).toContain("agentTraces")
    expect(tableNamesForCategory("workflow")).toContain("workflowRunEvents")
    expect(tableNamesForCategory("chat")).toContain("messageMedia")
    expect(tableNamesForCategory("memory")).toContain("memories")
    expect(tableNamesForCategory("knowledge")).toContain("knowledgeBases")
    expect(tableNamesForCategory("issue")).toContain("issues")
    // Every static core table now resolves to an explicit semantic category;
    // `"other"` is reserved for unknown dynamic plugin tables.
    expect(tableNamesForCategory("other")).toEqual([])
  })

  it("binds every portable table to a versioned backup field", () => {
    expect(PORTABLE_BACKUP_BINDINGS).toMatchObject({
      projects: "projects",
      sessionFolders: "sessionFolders",
      workflowFolders: "workflowFolders",
      workflows: "workflows",
      workflowVersions: "workflowVersions",
      knowledgeBases: "knowledgeBases",
      knowledgeBaseSources: "knowledgeBaseSources",
      knowledgeNotes: "knowledgeNotes",
      labels: "labels",
      issueProjects: "issueProjects",
      issueCycles: "issueCycles",
      issues: "issues",
      issueEvents: "issueEvents",
      issueCounters: "issueCounters",
      agentTeams: "agentTeams",
      agentTeammates: "agentTeammates",
      agentTeamTasks: "agentTeamTasks",
    })
    expect(new Set(Object.keys(PORTABLE_BACKUP_BINDINGS))).toEqual(PORTABLE_BACKUP_TABLES)
    expect(PORTABLE_BACKUP_BINDINGS.contextComments).toBe("contextComments")
    expect(PORTABLE_BACKUP_BINDINGS.providerProfiles).toBe("providerProfileStore")
    expect(policyForTable("tts_provider_keys")?.backupPolicy.mode).not.toBe("portable")
  })

  it("derives central retention executors without duplicate eval targets", () => {
    // Deduplicated in catalog order: `workInputBatches` and
    // `executionContextBundles` share one executor, and the earlier of the two
    // fixes where it lands in the sequence.
    expect(centralRetentionExecutorIds()).toEqual([
      "runtimeEvents",
      "actionReviewReceipts",
      "agentTraces",
      "behaviorEvents",
      "evalArtifacts",
      "evalOnline",
      "workSubmissions",
      "managedDesktopDeletion",
      "hostStateActions",
      "mediaGenerationJobs",
      "memoryGovernance",
      "notificationDelivery",
      "ocrResults",
      "usageHistory",
      "retrievalControl",
      "workflowAppData",
      "siteArtifacts",
      "syncTombstones",
    ])
    expect(policyForTable("ocrResults")?.retentionPolicy).toMatchObject({
      mode: "ttl",
      days: 30,
      enforcement: "central",
      executorId: "ocrResults",
    })
    expect(policyForTable("hostDispatchQueue")?.retentionPolicy).toMatchObject({
      mode: "ttl",
      days: 7,
      enforcement: "domain",
    })
    expect(policyForTable("botEventDeliveries")?.retentionPolicy).toMatchObject({
      mode: "ttl",
      days: 14,
      enforcement: "domain",
    })
    expect(policyForTable("terminalHistory")?.retentionPolicy).toMatchObject({
      mode: "cap",
      maxRows: 5_000,
      enforcement: "domain",
    })
    expect(policyForTable("agentTasks")?.retentionPolicy).toMatchObject({
      mode: "permanent",
      enforcement: "explicit-delete",
    })
  })

  it("fails closed for user history, sync state, and pending work during generic cleanup", () => {
    for (const name of [
      "agentTasks",
      "browserRecordings",
      "conversationOverrides",
      "hostSyncCursors",
      "skillRecordings",
      "syncTombstones",
      "terminalHistory",
    ] as const) {
      expect(policyForTable(name)?.cleanupPolicy).toBe("protected")
    }
    for (const name of [
      "agentTasks",
      "browserRecordings",
      "conversationOverrides",
      "evalTasks",
      "skillRecordings",
    ] as const) {
      expect(policyForTable(name)?.role).toBe("authoritative")
      expect(policyForTable(name)?.retentionPolicy.mode).toBe("permanent")
    }
    expect(policyForTable("chatInputHistory")?.role).toBe("authoritative")
    expect(policyForTable("chatInputHistory")?.retentionPolicy).toMatchObject({
      mode: "cap",
      maxRows: 100,
    })
    expect(policyForTable("agentTraces")?.cleanupPolicy).toBe("deep")
    expect(policyForTable("chatSearchState")?.cleanupPolicy).toBe("quick")
  })

  it("makes RuntimeTarget-owned tables cascade through both isolation levels", () => {
    expect(policyForTable("hostSyncCursors")).toMatchObject({
      accountScope: "runtime-target",
      deleteCascade: { account: true, runtimeTarget: true },
    })
    expect(policyForTable("syncTombstones")).toMatchObject({
      accountScope: "runtime-target",
      deleteCascade: { account: true, runtimeTarget: true },
    })
  })

  it("leaves a table out of quick cleanup when nothing refills it", () => {
    // Each of these reads as intact after a quick cleanup: the source stays
    // "ready", the sync cursor stays put, the server or panel stays open.
    for (const name of [
      "a2uiSurfaces",
      "githubIssueMirror",
      "knowledgeBaseChunks",
      "mcpServerSummaries",
      "projectChunks",
      "twinChunks",
    ] as const) {
      expect(policyForTable(name)?.cleanupPolicy).toBe("protected")
    }
  })

  // The cleanup dialog tells the user what each mode removes. A table that joins
  // or leaves a list may make `storage.cleanup.quickDesc` or `deepDesc` untrue in
  // both locales, so read them before updating this test.
  it("lists exactly what the cleanup dialog says a quick and a deep cleanup remove", () => {
    const tables = (policy: string) =>
      DATA_TABLE_CATALOG.filter((entry) => entry.cleanupPolicy === policy)
        .map((entry) => entry.name)
        .sort()
    expect(tables("quick")).toEqual([
      "chatSearchState",
      "chatSearchText",
      "chatTranscriptIndexState",
      "collabIssues",
      "collabOrgWorkspaces",
      "collabPlans",
      "collabRuns",
      "libraryTextSegments",
      "mcpCapabilityCache",
      "modelsDevCatalog",
      "openVsxCache",
      "openrouterCatalog",
      "providerCatalogAliases",
      "providerCatalogModels",
      "providerCatalogOfferings",
      "providerCatalogProviders",
      "providerCatalogRevisions",
      "providerCatalogState",
      "providerConnectionInventory",
      "providerOperationSnapshots",
      "remoteControlRunStatus",
      "vscodeExtensionRuntime",
    ])
    expect(tables("deep")).toEqual([
      "agentTraces",
      "automationAuditLog",
      "backupHistory",
      "connectorAudit",
      "gatewayRequestLog",
      "inboxTelemetryEvents",
      "integrationAudit",
      "mcpAuditLog",
      "pluginAuditLog",
      "pluginTelemetry",
      "remoteControlAudit",
      "unattendedExecAudit",
    ])
  })

  it("keeps the governance ledger device-local, protected, and out of companion sync", () => {
    for (const name of [
      "governanceConflicts",
      "governanceDecisionEvents",
      "governanceDecisions",
      "governanceEvidence",
      "governanceLineage",
      "governanceProvenance",
    ] as const) {
      expect(policyForTable(name)).toMatchObject({
        role: "audit",
        backupPolicy: { mode: "device-local" },
        syncPolicy: { mode: "none" },
        cleanupPolicy: "protected",
      })
      expect(COMPANION_SYNC_TABLES.has(name)).toBe(false)
    }
  })

  it("keeps Matrix encrypted recovery local, bounded, and protected", () => {
    expect(policyForTable("matrixPendingEncryptedEvents")).toMatchObject({
      role: "queue",
      sensitivity: "confidential",
      backupPolicy: { mode: "ephemeral" },
      syncPolicy: { mode: "none" },
      retentionPolicy: { mode: "cap", maxRows: 10_000, enforcement: "domain" },
      cleanupPolicy: "protected",
      expectedScale: "very-large",
    })
    expect(COMPANION_SYNC_TABLES.has("matrixPendingEncryptedEvents")).toBe(false)
  })

  it("governs issue authority, history, runs, and rebuildable GitHub mirrors", () => {
    expect(policyForTable("issues")).toMatchObject({
      role: "authoritative",
      sensitivity: "confidential",
      cleanupPolicy: "protected",
    })
    expect(policyForTable("issueEvents")).toMatchObject({
      role: "audit",
      sensitivity: "confidential",
      expectedScale: "large",
    })
    expect(policyForTable("githubIssueMirror")).toMatchObject({
      role: "cache",
      sensitivity: "confidential",
      backupPolicy: { mode: "derived" },
      cleanupPolicy: "protected",
    })
    // v174 execution bridge: the issue side owns the engine binding, so a run
    // is authoritative user history, swept only by the `deleteIssue` cascade.
    // It reaches a paired phone read-only: the mobile detail sheet says which
    // engine ran an issue and how it ended, which nothing else can answer.
    // `executionRuns` carries the generic run summary but has no idea which
    // issue asked for the work.
    expect(policyForTable("issueRuns")).toMatchObject({
      role: "authoritative",
      sensitivity: "confidential",
      backupPolicy: { mode: "device-local" },
      syncPolicy: { mode: "companion-readonly" },
      retentionPolicy: { mode: "permanent", enforcement: "explicit-delete" },
      cleanupPolicy: "protected",
    })
    expect(COMPANION_SYNC_TABLES.has("issueRuns")).toBe(true)
    // v223: the board groups by `cycleId`, so the cycle rows must reach the
    // phone or the grouping header prints a raw id.
    expect(COMPANION_SYNC_TABLES.has("issueCycles")).toBe(true)
    // The trail crosses too, so the phone renders one merged activity and
    // comment timeline rather than a detail sheet that stops at the fields.
    expect(COMPANION_SYNC_TABLES.has("issueEvents")).toBe(true)
    // The number allocator stays behind: it is keyed by `scopeId` rather than
    // `id`, and a read-only mirror has no business holding a write-side
    // allocator even if the key fitted.
    expect(COMPANION_SYNC_TABLES.has("issueCounters")).toBe(false)
  })
})

describe("thread-handoff journal", () => {
  it("is device-local, out of companion sync, and honest that nothing deletes it", () => {
    // The sweep retires an expired ticket in place (state -> aborted) rather
    // than removing it, and no delete path exists. A `ttl` or `cap` claim here
    // would describe a sweeper this table does not have.
    expect(policyForTable("threadHandoffTickets")).toMatchObject({
      role: "authoritative",
      backupPolicy: { mode: "device-local" },
      syncPolicy: { mode: "none" },
      retentionPolicy: { mode: "permanent", enforcement: "explicit-delete" },
      cleanupPolicy: "protected",
    })
    expect(policyForTable("threadHandoffTickets")?.retentionPolicy.reason).toMatch(
      /retired in place/
    )
    expect(COMPANION_SYNC_TABLES.has("threadHandoffTickets")).toBe(false)
  })

  it("classifies the Bot control plane", () => {
    // A delivery IS the retry unit: leased, backed off, dead-lettered and
    // replayable. Classifying it as authoritative would exempt it from the
    // queue expectations every other retry surface is held to.
    expect(policyForTable("botEventDeliveries")?.role).toBe("queue")
    expect(policyForTable("botDefinitions")?.role).toBe("authoritative")
    expect(policyForTable("botInstallations")?.role).toBe("authoritative")

    // A definition carries a prompt, an installation carries the configuration
    // a user filled in, and a delivery carries somebody's pull-request body.
    // None of the three is metadata.
    for (const table of ["botDefinitions", "botInstallations", "botEventDeliveries"] as const) {
      expect(policyForTable(table)?.contentProtection).toBe("encrypted-content")
    }

    // Definitions and installations survive until somebody deletes them.
    expect(policyForTable("botDefinitions")?.retentionPolicy.mode).toBe("permanent")
    expect(policyForTable("botInstallations")?.retentionPolicy.mode).toBe("permanent")
  })
})

describe("the sync_pull request contract mirrors this catalogue", () => {
  // `protocol/companion-request-schemas.json` is hand-written and gates the
  // request before it ever reaches the Host, so a name missing from its enum
  // is a 422 for a table the Host serves perfectly well — which is how
  // `plans`, `connectorDrafts` and `outboundQueue` became unpullable while
  // `sync_list_tables` kept advertising all 25.
  it("allows exactly the tables this catalogue declares syncable", async () => {
    const { readFileSync } = await import("node:fs")
    const { join } = await import("node:path")
    const catalog = JSON.parse(
      readFileSync(join(process.cwd(), "protocol/companion-request-schemas.json"), "utf8")
    ) as {
      commands: Record<string, { properties: { table: { enum: string[] } } }>
    }
    const declared = catalog.commands.sync_pull.properties.table.enum
    expect([...declared].sort()).toEqual([...COMPANION_SYNC_PROTOCOL_TABLE_NAMES].sort())
  })
})

describe("COMPANION_SYNC_DELETE_STRATEGY", () => {
  const ALLOWED = new Set(["tombstoned", "retention-pruned", "never-deleted", "singleton"])

  it("declares a delete strategy for exactly the companion protocol tables", () => {
    expect(Object.keys(COMPANION_SYNC_DELETE_STRATEGY).sort()).toEqual(
      [...COMPANION_SYNC_PROTOCOL_TABLE_NAMES].sort()
    )
  })

  it("uses only the four declared strategies", () => {
    for (const [table, strategy] of Object.entries(COMPANION_SYNC_DELETE_STRATEGY)) {
      expect({ table, allowed: ALLOWED.has(strategy) }).toEqual({ table, allowed: true })
    }
  })

  it("keeps settings the only singleton and tombstones the user-deletable tables", () => {
    expect(
      Object.entries(COMPANION_SYNC_DELETE_STRATEGY)
        .filter(([, strategy]) => strategy === "singleton")
        .map(([table]) => table)
    ).toEqual(["settings"])
    for (const table of [
      "skills",
      "plugins",
      "conversationOverrides",
      "templateDefinitions",
      "templatePackages",
      "sessions",
      "messages",
    ] as const) {
      expect(COMPANION_SYNC_DELETE_STRATEGY[table]).toBe("tombstoned")
    }
  })
})

describe("desktop pet", () => {
  it("treats the singleton state row as the irreplaceable row it is", () => {
    // Which Character is the pet, its conversation id and its DND timer.
    // Nothing anywhere can rebuild this, so it is authoritative by
    // declaration rather than by falling through the default.
    expect(policyForTable("petState")).toMatchObject({
      owner: "pet",
      role: "authoritative",
      accountScope: "account",
      cleanupPolicy: "protected",
    })
  })

  it("gives the subsystem its own storage bucket", () => {
    // Two of these tables hold real binaries. Reporting them under "other"
    // would leave the biggest thing a pet owner stores invisible in the
    // breakdown.
    for (const table of [
      "petState",
      "petCharacterBindings",
      "petModels",
      "petModelFiles",
      "petSpritePacks",
      "petMediaPackFiles",
      "petMediaPacks",
    ] as const) {
      expect(policyForTable(table)?.storageCategory).toBe("pet")
    }
  })

  it("budgets the binary tables as the large ones they are", () => {
    // 50 MiB per Live2D model, 25 MiB per sprite atlas. At the "medium"
    // default they were budgeted like rows of metadata.
    expect(policyForTable("petModelFiles")?.expectedScale).toBe("large")
    expect(policyForTable("petSpritePacks")?.expectedScale).toBe("large")
    expect(policyForTable("petMediaPackFiles")?.expectedScale).toBe("large")
  })

  it("does not mirror any pet table to a paired phone", () => {
    // The nurture game (and its remote-care RPC surface, ADR-0219) is gone
    // (ADR-0273): the pet runs only on the desktop, and none of its tables
    // are exposed through the Companion data plane.
    for (const table of [
      "petState",
      "petCharacterBindings",
      "petModels",
      "petModelFiles",
      "petSpritePacks",
      "petMediaPackFiles",
      "petMediaPacks",
    ] as const) {
      expect(COMPANION_SYNC_TABLES.has(table)).toBe(false)
      expect(policyForTable(table)?.syncPolicy.mode).toBe("none")
      expect(policyForTable(table)?.accountScope).toBe("account")
    }
  })
})

it("keeps the message revision clock local, permanent, and metadata-only", () => {
  expect(policyForTable("messageSyncClock")).toMatchObject({
    contentProtection: "metadata-only",
    accountScope: "runtime-target",
    syncPolicy: { mode: "none" },
    backupPolicy: { mode: "device-local" },
    retentionPolicy: { mode: "permanent" },
  })
  expect(PORTABLE_BACKUP_TABLES.has("messageSyncClock")).toBe(false)
  expect(COMPANION_SYNC_TABLES.has("messageSyncClock")).toBe(false)
})

describe("Notification V2 (ADR-0190)", () => {
  const tables = [
    "notificationTargets",
    "notificationSubscriptions",
    "notificationProjectionWork",
    "runResultSummaries",
    "notificationPublications",
    "notificationDeliveryIntents",
    "notificationDeliveryAttempts",
    "notificationPolicyState",
    "notificationTimers",
    "notificationAggregateMembers",
  ] as const

  it("stays on the host: account-scoped, out of companion sync and portable backup", () => {
    for (const table of tables) {
      expect(policyForTable(table)).toMatchObject({
        accountScope: "account",
        syncPolicy: { mode: "none" },
        cleanupPolicy: "protected",
      })
      expect(PORTABLE_BACKUP_TABLES.has(table)).toBe(false)
    }
  })

  it("encrypts the three rows that carry something a reader could use", () => {
    // A conversation handle and label, a rendered payload, a run's quoted
    // output. The rest are ids, states, cursors, hashes and error codes.
    for (const table of [
      "notificationTargets",
      "notificationDeliveryIntents",
      "runResultSummaries",
    ] as const) {
      expect(policyForTable(table)).toMatchObject({
        sensitivity: "confidential",
        contentProtection: "encrypted-content",
      })
    }
    for (const table of tables.filter(
      (name) =>
        name !== "notificationTargets" &&
        name !== "notificationDeliveryIntents" &&
        name !== "runResultSummaries"
    )) {
      expect(policyForTable(table)?.contentProtection).toBe("metadata-only")
    }
  })

  it("names the retry work queues, the send ledger an audit trail, and summaries a projection", () => {
    for (const table of [
      "notificationDeliveryIntents",
      "notificationProjectionWork",
      "notificationTimers",
      "notificationAggregateMembers",
    ] as const) {
      expect(policyForTable(table)?.role).toBe("queue")
    }
    expect(policyForTable("notificationDeliveryAttempts")?.role).toBe("audit")
    expect(policyForTable("runResultSummaries")).toMatchObject({
      role: "projection",
      backupPolicy: { mode: "derived" },
    })
    expect(policyForTable("notificationTargets")?.role).toBe("authoritative")
    expect(policyForTable("notificationSubscriptions")?.role).toBe("authoritative")
  })

  it("follows the inbox's retention window through one central sweep", () => {
    for (const table of [
      "notificationDeliveryAttempts",
      "notificationTimers",
      "notificationAggregateMembers",
      "notificationPublications",
    ] as const) {
      expect(policyForTable(table)?.retentionPolicy).toMatchObject({
        mode: "ttl",
        days: 30,
        enforcement: "central",
        executorId: "notificationDelivery",
      })
    }
    // Intents are the dedupe key: compacted by the same sweep, never deleted.
    expect(policyForTable("notificationDeliveryIntents")?.retentionPolicy).toMatchObject({
      mode: "permanent",
      enforcement: "explicit-delete",
    })
    expect(policyForTable("notificationDeliveryIntents")?.retentionPolicy.reason).toMatch(
      /compacted/
    )
    // What a re-projection is decided against is left alone.
    for (const table of [
      "notificationTargets",
      "notificationSubscriptions",
      "notificationProjectionWork",
      "notificationPolicyState",
      "runResultSummaries",
    ] as const) {
      expect(policyForTable(table)?.retentionPolicy).toMatchObject({
        mode: "permanent",
        enforcement: "explicit-delete",
      })
    }
  })
})

it("keeps the encrypted session list derived and outside both sync protocols", () => {
  const entry = DATA_TABLE_CATALOG.find((table) => table.name === "sessionList")
  expect(entry).toMatchObject({
    role: "projection",
    contentProtection: "encrypted-content",
    sensitivity: "confidential",
    backupPolicy: { mode: "derived" },
    syncPolicy: { mode: "none" },
    accountSync: { mode: "none" },
    cleanupPolicy: "protected",
  })
})

it("retains desktop cleanup intents until Host acknowledgment without sync or portable backup", () => {
  const policy = policyForTable("managedDesktopDeletionOutbox")!
  expect(policy.retentionPolicy).toMatchObject({
    mode: "permanent",
    enforcement: "central",
    executorId: "managedDesktopDeletion",
  })
  expect(policy.cleanupPolicy).toBe("protected")
  expect(policy.backupPolicy.mode).toBe("device-local")
  expect(policy.syncPolicy.mode).toBe("none")
  expect(policy.accountSync.mode).toBe("none")
})

it("keeps copy bindings device-local and outside sync, exports and plugin wipes", () => {
  expect(policyForTable("remoteDocumentConnections")).toMatchObject({
    owner: "docs-providers",
    accountScope: "account",
    backupPolicy: { mode: "device-local" },
    accountSync: { mode: "none" },
    syncPolicy: { mode: "none" },
    deleteCascade: { account: true, plugin: false },
    cleanupPolicy: "protected",
  })
  expect(PORTABLE_BACKUP_TABLES.has("remoteDocumentConnections")).toBe(false)
  expect(COMPANION_SYNC_TABLES.has("remoteDocumentConnections")).toBe(false)
  expect(ACCOUNT_SYNC_TABLES.has("remoteDocumentConnections")).toBe(false)
})

it("keeps Host auth metadata device-local and secrets externalized", () => {
  expect(policyForTable("syncLeases")).toMatchObject({
    owner: "plugin-auth",
    backupPolicy: { mode: "device-local" },
    accountSync: { mode: "none" },
    syncPolicy: { mode: "none" },
    retentionPolicy: { mode: "ttl", enforcement: "domain", executorId: "sync-leases" },
  })
  expect(policyForTable("connectionBindings")).toMatchObject({
    owner: "plugin-auth",
    accountScope: "account",
    backupPolicy: { mode: "device-local" },
    accountSync: { mode: "none" },
    deleteCascade: { account: true },
  })
  expect(policyForTable("authConnections")).toMatchObject({
    contentProtection: "secret-externalized",
    backupPolicy: { mode: "device-local" },
    accountSync: { mode: "none" },
    deleteCascade: { account: true },
  })
  expect(policyForTable("authAttempts")).toMatchObject({
    backupPolicy: { mode: "ephemeral" },
    retentionPolicy: { mode: "ttl", enforcement: "domain" },
  })
})

/**
 * ADR-0250 §14: a module claims its tables in its manifest, and the catalog's
 * owner follows the claim. A table no manifest claims keeps the transitional
 * guess until one does.
 */
describe("table owners", () => {
  const claims = hostModules().flatMap((manifest) =>
    (manifest.tables ?? []).map((table) => [table, manifest.id] as const)
  )

  it("resolves exactly the manifest claims without loading the host module graph", () => {
    jest.doMock("@/lib/modules/generated/host", () => {
      throw new Error("The data catalog must not pull in every host module")
    })
    try {
      jest.isolateModules(() => {
        const catalog = jest.requireActual<typeof import("./table-catalog")>("./table-catalog")
        const owners = new Map<string, string>(claims)
        for (const table of CORE_TABLE_NAMES) {
          expect([table, catalog.manifestTableOwner(table)]).toEqual([table, owners.get(table)])
        }
      })
    } finally {
      jest.dontMock("@/lib/modules/generated/host")
    }
  })

  it("names the claiming module for every table a manifest claims", () => {
    expect(claims.length).toBeGreaterThan(0)
    for (const [table, module] of claims) {
      expect([table, manifestTableOwner(table)]).toEqual([table, module])
      expect([table, policyForTable(table as (typeof CORE_TABLE_NAMES)[number])?.owner]).toEqual([
        table,
        module,
      ])
    }
  })

  it("is eval's for the eval tables, which eval's manifest claims", () => {
    for (const table of CORE_TABLE_NAMES.filter((name) => name.startsWith("eval")))
      expect([table, policyForTable(table)?.owner]).toEqual([table, "eval"])
  })

  it("uses the explicit claim even when it agrees with the prefix", () => {
    expect(manifestTableOwner("petState")).toBe("pet")
    expect(policyForTable("petState")?.owner).toBe("pet")
  })

  it("keeps the transitional owner for a table no manifest claims", () => {
    expect(manifestTableOwner("sessionFolders")).toBeUndefined()
    expect(policyForTable("sessionFolders")?.owner).toBe("session")
    expect(manifestTableOwner("syncLeases")).toBeUndefined()
    expect(policyForTable("syncLeases")?.owner).toBe("plugin-auth")
    expect(manifestTableOwner("no-such-table")).toBeUndefined()
  })
})
