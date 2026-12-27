"use client"

import { useMemo, useSyncExternalStore } from "react"
import {
  templateCatalog,
  type TemplateCatalog,
  type TemplateCatalogQuery,
} from "@/lib/templates/catalog"

export function useTemplateCatalog(
  query: TemplateCatalogQuery = {},
  catalog: TemplateCatalog = templateCatalog
) {
  const snapshot = useSyncExternalStore(
    catalog.subscribe,
    catalog.getSnapshot,
    catalog.getServerSnapshot
  )
  const { domain, status, source, trust, platform, text } = query
  const definitions = useMemo(() => {
    // `query` reads the catalog's current snapshot, so a new one is a new answer.
    void snapshot
    return catalog.query({ domain, status, source, trust, platform, text })
  }, [catalog, snapshot, domain, status, source, trust, platform, text])
  return { definitions, revision: snapshot.revision }
}
