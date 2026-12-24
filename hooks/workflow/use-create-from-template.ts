"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"
import { toast } from "sonner"
import type { TemplateDefinitionEnvelope } from "@cognia/plugin-contract/lib/templates/contracts"
import { usePlatform } from "@/hooks/use-platform"
import { loadPort } from "@/lib/modules/ports"
import "@/types/modules/ports/workflow-from-template"

/**
 * Create a workflow from a catalog template and open it in the editor. A
 * template that needs input or a decision first opens in the template library.
 * `creating` is the content hash of the template being created.
 */
export function useCreateFromTemplate() {
  const router = useRouter()
  const platform = usePlatform()
  const [creating, setCreating] = useState<string>()

  const create = async (definition: TemplateDefinitionEnvelope): Promise<void> => {
    setCreating(definition.contentHash)
    try {
      const templates = await loadPort("workflow-from-template")
      const workflowId =
        (await templates?.create(
          definition,
          platform === "mobile" || platform === "web" ? platform : "desktop"
        )) ?? null
      router.push(
        workflowId === null
          ? `/templates?definition=${encodeURIComponent(definition.id)}`
          : `/workflows/editor?id=${encodeURIComponent(workflowId)}`
      )
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setCreating(undefined)
    }
  }

  return { create, creating }
}
