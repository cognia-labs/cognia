import fs from "node:fs"
import path from "node:path"
import ts from "typescript"

import {
  createMessageResolver,
  loadHeadlessRuntimeMessageResolver,
  loadMessageResolver,
} from "./i18n"

describe("headless message resolution", () => {
  const resolve = createMessageResolver({
    settings: {
      backup: {
        done: "Backup finished",
        failed: "Backup failed: {reason}",
        count: "{count} files",
      },
    },
    flat: "top-level",
  })

  it("resolves dot-path keys", () => {
    expect(resolve("settings.backup.done")).toBe("Backup finished")
    expect(resolve("flat")).toBe("top-level")
  })

  it("interpolates {param} placeholders", () => {
    expect(resolve("settings.backup.failed", { reason: "disk full" })).toBe(
      "Backup failed: disk full"
    )
    expect(resolve("settings.backup.count", { count: 3 })).toBe("3 files")
  })

  it("leaves unknown placeholders and keys intact", () => {
    expect(resolve("settings.backup.failed")).toBe("Backup failed: {reason}")
    expect(resolve("settings.backup.missing")).toBe("settings.backup.missing")
    expect(resolve("settings")).toBe("settings")
  })

  it("loads both locales' aggregate messages", async () => {
    const en = await loadMessageResolver("en")
    const zh = await loadMessageResolver("zh-CN")
    // A key that must exist in both aggregates — resolving to something other
    // than the key itself proves the tree loaded.
    const probe = "common.cancel"
    expect(en(probe)).not.toBe(probe)
    expect(zh(probe)).not.toBe(probe)
    expect(en(probe)).not.toBe(zh(probe))
  })

  it("loads the slim headless runtime namespaces for both locales", async () => {
    const en = await loadHeadlessRuntimeMessageResolver("en")
    const zh = await loadHeadlessRuntimeMessageResolver("zh-CN")
    const backupKey = "settings.data.webdav.startup.scheduledMissingDestination"
    const issueKey = "issues.title"
    expect(en(backupKey)).not.toBe(backupKey)
    expect(zh(backupKey)).not.toBe(backupKey)
    expect(en(backupKey)).not.toBe(zh(backupKey))
    expect(en(issueKey)).not.toBe(issueKey)
    expect(zh(issueKey)).not.toBe(issueKey)
  })

  it("covers every resolveMessage() namespace and literal key used by lib/headless/runtimes", async () => {
    const runtimesDir = path.join(__dirname, "runtimes")
    const files = fs
      .readdirSync(runtimesDir)
      .filter((name) => name.endsWith(".ts") && !name.includes(".test."))

    const allowedPrefixes = ["issues.", "settings.data."]
    const literalKeys: string[] = []
    let inspectedCalls = 0

    for (const file of files) {
      const fullPath = path.join(runtimesDir, file)
      const sourceText = fs.readFileSync(fullPath, "utf8")
      const sf = ts.createSourceFile(fullPath, sourceText, ts.ScriptTarget.Latest, true)
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression
          const isResolveMessage =
            (ts.isIdentifier(callee) && callee.text === "resolveMessage") ||
            (ts.isPropertyAccessExpression(callee) && callee.name.text === "resolveMessage")
          if (isResolveMessage) {
            inspectedCalls += 1
            const firstArg = node.arguments[0]
            expect(firstArg).toBeDefined()
            if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
              expect(allowedPrefixes.some((prefix) => firstArg.text.startsWith(prefix))).toBe(true)
              literalKeys.push(firstArg.text)
            } else if (ts.isTemplateExpression(firstArg)) {
              expect(allowedPrefixes.some((prefix) => firstArg.head.text.startsWith(prefix))).toBe(
                true
              )
            } else {
              throw new Error(
                `${file}: resolveMessage() must use a statically checkable namespace prefix`
              )
            }
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }

    expect(inspectedCalls).toBeGreaterThan(0)
    expect(literalKeys.length).toBeGreaterThan(0)
    const [en, zh] = await Promise.all([
      loadHeadlessRuntimeMessageResolver("en"),
      loadHeadlessRuntimeMessageResolver("zh-CN"),
    ])
    for (const key of literalKeys) {
      expect(en(key)).not.toBe(key)
      expect(zh(key)).not.toBe(key)
    }
  })
})
