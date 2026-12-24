"use client"

/**
 * PluginCapabilitiesSection — lists the workflow capabilities contributed by
 * installed plugins: custom nodes + triggers (ADR-0017, via the node catalog)
 * and complete workflow templates (the template catalog, which holds both
 * `manifest.workflowTemplates` and template packages).
 *
 * Nodes/triggers are read-only here (registration is owned by the plugin
 * manager). Templates carry a chip per missing dependency and a "Use" action
 * that creates a workflow the way the template library does.
 */

import { useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { Boxes, FileStackIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  getPluginCatalogSnapshot,
  subscribePluginCatalog,
  type NodeCatalogEntry,
} from "@/lib/workflow/nodes/catalog"
import {
  getWorkflowTemplatesRevision,
  subscribeWorkflowTemplates,
} from "@/lib/plugin/registries/workflow-template-registry"
import { useTemplateCatalog } from "@/hooks/use-template-catalog"
import { useCreateFromTemplate } from "@/hooks/workflow/use-create-from-template"
import { isWorkflowNodeGroupDefinition } from "@/lib/workflow/node-groups/materialize"
import { missingTemplateDependencies } from "@/lib/workflow/templates/template-dependencies"

function usePluginCatalog(): readonly NodeCatalogEntry[] {
  return useSyncExternalStore(
    subscribePluginCatalog,
    getPluginCatalogSnapshot,
    getPluginCatalogSnapshot
  )
}

export function PluginCapabilitiesSection() {
  const t = useTranslations("workflowEditor.settings.plugins")
  const { create, creating } = useCreateFromTemplate()
  const entries = usePluginCatalog()
  const triggers = entries.filter((e) => e.kind.startsWith("trigger."))
  const nodes = entries.filter((e) => !e.kind.startsWith("trigger."))
  const templates = useTemplateCatalog({ domain: "workflow", source: "plugin" }).definitions.filter(
    (definition) => !isWorkflowNodeGroupDefinition(definition)
  )
  // Render again when a template's declared dependencies come or go.
  useSyncExternalStore(
    subscribeWorkflowTemplates,
    getWorkflowTemplatesRevision,
    getWorkflowTemplatesRevision
  )

  if (entries.length === 0 && templates.length === 0) {
    return <p className="text-xs text-muted-foreground">{t("empty")}</p>
  }

  return (
    <div className="space-y-3" data-testid="plugin-capabilities-section">
      {nodes.length > 0 ? (
        <CapabilityGroup
          label={t("sections.nodes")}
          entries={nodes}
          formatContributedBy={(pluginId) => t("contributedBy", { plugin: pluginId })}
        />
      ) : null}
      {triggers.length > 0 ? (
        <CapabilityGroup
          label={t("sections.triggers")}
          entries={triggers}
          formatContributedBy={(pluginId) => t("contributedBy", { plugin: pluginId })}
        />
      ) : null}
      {templates.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            {t("sections.templates")}
          </p>
          {templates.map((template) => {
            const { id, version, metadata, provenance } = template
            const missing = missingTemplateDependencies(template)
            return (
              <div
                key={`${id}@${version}`}
                className="rounded-md border border-transparent bg-muted/50 px-2 py-1.5"
                data-testid={`plugin-template-${id}`}
              >
                <div className="flex items-start gap-2">
                  <FileStackIcon
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{metadata.name}</p>
                    {provenance.pluginId ? (
                      <p className="truncate text-[11px] text-muted-foreground">
                        {t("contributedBy", { plugin: provenance.pluginId })}
                      </p>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={creating !== undefined}
                    onClick={() => void create(template)}
                    data-testid={`plugin-template-use-${id}`}
                  >
                    {t("useTemplate")}
                  </Button>
                </div>
                {missing.length > 0 ? (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {missing.map((missingId) => (
                      <span
                        key={missingId}
                        className="rounded bg-amber-500/15 px-1.5 py-px text-[10px] text-amber-700 dark:text-amber-300"
                      >
                        {t("missingDep", { id: missingId })}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function CapabilityGroup({
  label,
  entries,
  formatContributedBy,
}: {
  label: string
  entries: readonly NodeCatalogEntry[]
  formatContributedBy: (pluginId: string) => string
}) {
  return (
    <div className="space-y-1.5">
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </p>
      {entries.map((entry) => (
        <div
          key={entry.kind}
          className="flex items-start gap-2 rounded-md border border-transparent bg-muted/50 px-2 py-1.5"
          data-testid={`plugin-capability-${entry.kind}`}
        >
          <Boxes className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{entry.label}</p>
            {entry.pluginId ? (
              <p className="truncate text-[11px] text-muted-foreground">
                {formatContributedBy(entry.pluginId)}
              </p>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  )
}
