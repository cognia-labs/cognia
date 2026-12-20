import fs from "node:fs"
import path from "node:path"

const root = process.cwd()
const outDir = path.join(root, "docs/plans/chat-detail-prototype")
const srcDir = path.join(outDir, "src")

const read = (f) => fs.readFileSync(path.join(srcDir, f), "utf8")
const iconB64 = fs.readFileSync(path.join(root, "src-tauri/icons/128x128.png")).toString("base64")

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Cognia 对话详情页 · Before / After 优化交互对照原型</title>
<style>
${read("tokens-and-base.css")}
${read("components.css")}
${read("compare.css")}
</style>
</head>
<body>
<div id="app"></div>
<script>
${read("icons.js")}
</script>
<script>
${read("i18n-and-data.js")}
${read("compare-data.js")}
window.CHAT_DATA.ICON_DATA_URI = "data:image/png;base64,${iconB64}";
</script>
<script>
${read("render-shell.js")}
${read("render-chat.js")}
${read("render-workbench-and-dialogs.js")}
${read("render-after.js")}
${read("compare-app.js")}
</script>
</body>
</html>
`

const outPath = path.join(outDir, "cognia-chat-detail-compare.html")
fs.writeFileSync(outPath, html, "utf8")
console.log("Built comparison prototype:")
console.log(" -", outPath, fs.statSync(outPath).size, "bytes")
