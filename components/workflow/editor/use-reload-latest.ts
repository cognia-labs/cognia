import { useCallback } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { reloadStoredWorkflow } from "@/lib/workflow/editor/persist-workflow"
import type { EditorStore } from "@/lib/workflow/editor/store"

/**
 * What every "the workflow was saved somewhere else" offers: the latest version
 * in place of what the editor holds, and word that Undo brings that back.
 */
export function useReloadLatest(store: EditorStore): () => Promise<void> {
  const t = useTranslations("workflows.canvasToast")
  return useCallback(async () => {
    try {
      if (await reloadStoredWorkflow(store)) toast.success(t("reloaded"))
      else toast.error(t("reloadMissing"))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("reloadFailed"))
    }
  }, [store, t])
}
