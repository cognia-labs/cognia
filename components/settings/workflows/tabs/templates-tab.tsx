"use client"

import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { PlayIcon, SparklesIcon } from "lucide-react"
import { listTemplateWorkflows } from "@/lib/db/workflows"
import { WorkflowCard } from "@/components/workflow/library/workflow-card"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { useTemplateCatalog } from "@/hooks/use-template-catalog"
import { useCreateFromTemplate } from "@/hooks/workflow/use-create-from-template"
import { isWorkflowNodeGroupDefinition } from "@/lib/workflow/node-groups/materialize"

export function TemplatesTab() {
  const t = useTranslations("workflows.templateLibrary")
  const { create, creating } = useCreateFromTemplate()
  const legacyTemplates = useLiveQuery(() => listTemplateWorkflows(), [])
  // A node group is inserted into an open canvas; it is not a workflow to create.
  const definitions = useTemplateCatalog({ domain: "workflow" }).definitions.filter(
    (definition) => !isWorkflowNodeGroupDefinition(definition)
  )

  if (legacyTemplates === undefined && definitions.length === 0) {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-32 rounded-lg" />
        ))}
      </div>
    )
  }

  if (definitions.length === 0 && legacyTemplates?.length === 0) {
    return (
      <Empty className="mx-auto max-w-md py-12">
        <EmptyHeader>
          <EmptyMedia>
            <SparklesIcon className="size-8" aria-hidden="true" />
          </EmptyMedia>
        </EmptyHeader>
        <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
        <EmptyDescription>{t("emptyDescription")}</EmptyDescription>
      </Empty>
    )
  }

  if (definitions.length > 0) {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {definitions.map((definition) => (
          <Card key={`${definition.id}@${definition.version ?? definition.revision}`}>
            <CardHeader className="pb-2">
              <div className="flex items-start justify-between gap-2">
                <CardTitle className="text-base">{definition.metadata.name}</CardTitle>
                <Badge variant="outline">
                  {t(`trust.${definition.provenance.trust ?? "unsigned"}`)}
                </Badge>
              </div>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="line-clamp-3 text-sm text-muted-foreground">
                {definition.metadata.description ?? t("noDescription")}
              </p>
              <Button
                size="sm"
                onClick={() => void create(definition)}
                disabled={creating === definition.contentHash}
              >
                <PlayIcon className="size-4" />
                {creating === definition.contentHash ? t("creating") : t("create")}
              </Button>
            </CardContent>
          </Card>
        ))}
      </div>
    )
  }

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {legacyTemplates?.map((wf) => (
        <WorkflowCard key={wf.id} workflow={wf} />
      ))}
    </div>
  )
}
