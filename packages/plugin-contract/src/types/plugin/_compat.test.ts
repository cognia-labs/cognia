import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  KNOWLEDGE_FILE_TYPE_VALUES,
  type KnowledgeFile as DocumentFile,
} from "@cognia/document/types"
import type { KnowledgeFile, Project } from "./_compat"
import type { PluginProjectAPI } from "./plugin"

describe("plugin project knowledge files", () => {
  it("uses the document contract without redeclaring KnowledgeFile", () => {
    const source = readFileSync(join(__dirname, "_compat.ts"), "utf8")
    expect(source.match(/^\s*(?:export\s+)?(?:type|interface)\s+KnowledgeFile\b/m)).toBeNull()
  })

  it("accepts all document formats through the project API", () => {
    const formats: readonly KnowledgeFile["type"][] = KNOWLEDGE_FILE_TYPE_VALUES
    const files: Project["knowledgeBase"] = formats.map((type) => ({
      id: type,
      name: `sample.${type}`,
      type,
      content: "source",
      size: 6,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }))
    const results: Awaited<ReturnType<PluginProjectAPI["getKnowledgeFiles"]>> = files
    const documents: DocumentFile[] = results
    expect(documents.map((file) => file.type)).toEqual(KNOWLEDGE_FILE_TYPE_VALUES)
  })
})
