import fs from "node:fs"
import path from "node:path"

const root = process.cwd()
const outDir = path.join(root, "docs/plans/about-prototype")
const srcDir = path.join(outDir, "src")

const css = fs.readFileSync(path.join(srcDir, "tokens.css"), "utf8")
const sharedJs = fs.readFileSync(path.join(srcDir, "i18n-and-data.js"), "utf8")
const replicaJs = fs.readFileSync(path.join(srcDir, "replica-views.js"), "utf8")
const redesignJs = fs.readFileSync(path.join(srcDir, "redesign-views.js"), "utf8")

const iconB64 = fs.readFileSync(path.join(root, "src-tauri/icons/128x128.png")).toString("base64")
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
const runtimeDeps = Object.entries(pkg.dependencies).sort(([a], [b]) => a.localeCompare(b))

const cargo = fs.readFileSync(path.join(root, "Cargo.toml"), "utf8")
const membersMatch = cargo.match(/members\s*=\s*\[([\s\S]*?)\]/)
const rustCrates = membersMatch
  ? (membersMatch[1].match(/"[^"]+"/g) || []).map((s) => s.slice(1, -1))
  : []

function buildHtml(title, viewJs) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
<style>
${css}
</style>
</head>
<body>
<div id="app"></div>
<script>
${sharedJs}
window.ABOUT_DATA.ICON_DATA_URI = "data:image/png;base64,${iconB64}";
window.ABOUT_DATA.RUNTIME_DEPS = ${JSON.stringify(runtimeDeps)};
window.ABOUT_DATA.RUST_CRATES = ${JSON.stringify(rustCrates)};
</script>
<script>
${viewJs}
</script>
</body>
</html>
`
}

const replicaPath = path.join(outDir, "cognia-about-current-replica.html")
const redesignPath = path.join(outDir, "cognia-about-redesign-prototype.html")

fs.writeFileSync(
  replicaPath,
  buildHtml("Cognia 关于页面 · 现状 1:1 完整复刻原型（Before）", replicaJs)
)
fs.writeFileSync(redesignPath, buildHtml("Cognia 关于页面 · 重构优化交互原型（After）", redesignJs))

console.log("Built standalone prototypes:")
console.log(" -", replicaPath, fs.statSync(replicaPath).size, "bytes")
console.log(" -", redesignPath, fs.statSync(redesignPath).size, "bytes")
