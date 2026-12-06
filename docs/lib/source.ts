import { docs } from "collections/server"
import { loader } from "fumadocs-core/source"
import { docsSourceOptions } from "@/lib/i18n"

export const source = loader({
  ...docsSourceOptions,
  source: docs.toFumadocsSource(),
})
