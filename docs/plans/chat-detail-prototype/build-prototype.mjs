import fs from "node:fs"
import path from "node:path"

const root = process.cwd()
const outDir = path.join(root, "docs/plans/chat-detail-prototype")
const srcDir = path.join(outDir, "src")

const tokensCss = fs.readFileSync(path.join(srcDir, "tokens-and-base.css"), "utf8")
const componentsCss = fs.readFileSync(path.join(srcDir, "components.css"), "utf8")
const iconsJs = fs.readFileSync(path.join(srcDir, "icons.js"), "utf8")
const i18nAndDataJs = fs.readFileSync(path.join(srcDir, "i18n-and-data.js"), "utf8")
const renderShellJs = fs.readFileSync(path.join(srcDir, "render-shell.js"), "utf8")
const renderChatJs = fs.readFileSync(path.join(srcDir, "render-chat.js"), "utf8")
const renderWorkbenchJs = fs.readFileSync(
  path.join(srcDir, "render-workbench-and-dialogs.js"),
  "utf8"
)
const appJs = fs.readFileSync(path.join(srcDir, "app.js"), "utf8")

const iconB64 = fs.readFileSync(path.join(root, "src-tauri/icons/128x128.png")).toString("base64")

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Cognia 对话详情页 · 现状 1:1 完整复刻原型</title>
<style>
${tokensCss}
${componentsCss}
</style>
</head>
<body>
<div id="app"></div>
<script>
${iconsJs}
</script>
<script>
${i18nAndDataJs}
window.CHAT_DATA.ICON_DATA_URI = "data:image/png;base64,${iconB64}";
</script>
<script>
${renderShellJs}
${renderChatJs}
${renderWorkbenchJs}
${appJs}
</script>
</body>
</html>
`

const outPath = path.join(outDir, "cognia-chat-detail-current-replica.html")
fs.writeFileSync(outPath, html, "utf8")
console.log("Built standalone prototype:")
console.log(" -", outPath, fs.statSync(outPath).size, "bytes")
