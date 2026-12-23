import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

// Static contracts of the Android shell that no JVM test reaches: Gradle
// repository wiring, the share-intent rewrite and the declared permissions.
const read = (path) => readFileSync(new URL(`../android/${path}`, import.meta.url), "utf8")

test("plugin buildscripts that still declare JCenter resolve through Maven Central", () => {
  const root = read("build.gradle")
  assert.match(
    root,
    /subprojects \{\s+buildscript\.repositories\.withType\(MavenArtifactRepository\)\.configureEach \{ repo ->\s+if \(repo\.url\?\.host == 'jcenter\.bintray\.com'\) \{\s+repo\.url = 'https:\/\/repo\.maven\.apache\.org\/maven2\/'/
  )
  const code = root
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n")
  assert.doesNotMatch(code, /jcenter\(\)/)
})

test("every system share is stamped with its own id before the bridge captures it", () => {
  const activity = read("app/src/main/java/com/cognia/mobile/MainActivity.java")
  assert.match(activity, /String shareId = UUID\.randomUUID\(\)\.toString\(\);/)
  assert.match(activity, /appendQueryParameter\("shareId", shareId\)/)
  // Rewritten on cold start before super.onCreate and on warm start before
  // super.onNewIntent; a recreated Activity sees ACTION_VIEW and keeps the id.
  assert.match(activity, /rewriteShareIntent\(getIntent\(\)\);\s+super\.onCreate/)
  assert.match(activity, /rewriteShareIntent\(intent\);\s+super\.onNewIntent/)
  assert.match(
    activity,
    /!Intent\.ACTION_SEND\.equals\(action\) && !Intent\.ACTION_SEND_MULTIPLE\.equals\(action\)/
  )
})

test("shared files are copied by share id and never ride the deep link (F6)", () => {
  const activity = read("app/src/main/java/com/cognia/mobile/MainActivity.java")
  const manifest = read("app/src/main/AndroidManifest.xml")
  assert.match(activity, /registerPlugin\(CogniaShareIntakePlugin\.class\)/)
  assert.match(
    activity,
    /CogniaShareIntake\.start\(\s*this,\s*shareId,\s*streams,\s*intent\.getType\(\),\s*shareTitle,\s*shareText,\s*shareUrl\s*\);\s+deeplink\.appendQueryParameter\("files", "1"\)/
  )
  // Only the id and a flag: no stream URI or path is ever put on the link.
  assert.doesNotMatch(activity, /appendQueryParameter\("(path|file|uri|stream)"/)
  for (const action of ["SEND", "SEND_MULTIPLE"]) {
    const filter = manifest.match(
      new RegExp(`<intent-filter>\\s*<action android:name="android\\.intent\\.action\\.${action}" />([\\s\\S]*?)</intent-filter>`)
    )?.[1]
    assert.ok(filter, `${action} filter`)
    for (const type of ["text/*", "image/*", "video/*", "application/*"]) {
      assert.ok(filter.includes(`android:mimeType="${type}"`), `${action} ${type}`)
    }
  }
  const plugin = read("app/src/main/java/com/cognia/mobile/CogniaShareIntakePlugin.java")
  assert.match(plugin, /@CapacitorPlugin\(name = "CogniaShareIntake"\)/)
  for (const method of ["take", "release", "pending"]) {
    assert.match(plugin, new RegExp(`@PluginMethod\\s+public void ${method}\\(PluginCall call\\)`))
  }
})

test("photo picking needs no broad media read permission", () => {
  const manifest = read("app/src/main/AndroidManifest.xml")
  assert.doesNotMatch(manifest, /<uses-permission[^>]*READ_MEDIA_(IMAGES|VIDEO)/)
})

test("Android crash collectors use one store and API 24-compatible blank checks",()=>{
 const java=(file)=>read("app/src/main/java/com/cognia/mobile/"+file+".java")
 assert.doesNotMatch(java("CogniaCrashPlugin"),/\.isBlank\(/)
 assert.match(java("CogniaCrashStore"),/static synchronized CogniaCrashStore get\(/)
 assert.match(java("CogniaCrashStore"),/private CogniaCrashStore\(/)
 for (const caller of ["CogniaLocalReportSender","CogniaApplication","CogniaCrashPlugin"]) assert.match(java(caller),/CogniaCrashStore\.get\(/)
 assert.match(java("CogniaCrashStore"),/CogniaCrashPolicy\.redactPayload\(rawPayload\)/)
})
test("app handoff handles activity loss before dispatch",()=>{
 const source=read("app/src/main/java/com/cognia/mobile/CogniaAppHandoffPlugin.java")
 assert.match(source,/activity == null \|\| activity\.isFinishing\(\) \|\| activity\.isDestroyed\(\)/)
 assert.doesNotMatch(source,/getActivity\(\)\.startActivity/)
})

test("Android system chrome plugin paints DecorView background and is registered", () => {
  const activity = read("app/src/main/java/com/cognia/mobile/MainActivity.java")
  const plugin = read("app/src/main/java/com/cognia/mobile/CogniaSystemChromePlugin.java")
  assert.match(activity, /registerPlugin\(CogniaSystemChromePlugin\.class\)/)
  assert.match(plugin, /@CapacitorPlugin\(name = "CogniaSystemChrome"\)/)
  assert.match(plugin, /decorView\.setBackgroundColor\(color\)/)
  assert.match(plugin, /decorView\.setPadding\(padLeft, padTop, padRight, padBottom\)/)
  assert.match(plugin, /decorView\.requestApplyInsets\(\)/)
  assert.match(plugin, /window\.setBackgroundDrawable\(new ColorDrawable\(color\)\)/)
  assert.doesNotMatch(plugin, /\.isBlank\(/)
})

test("CapacitorHttp writes binary uploads on every supported Android version", () => {
  assert.match(read("variables.gradle"), /minSdkVersion = 24/)
  const connection = readFileSync(
    new URL(
      "../node_modules/@capacitor/android/capacitor/src/main/java/com/getcapacitor/plugin/util/CapacitorHttpUrlConnection.java",
      import.meta.url
    ),
    "utf8"
  )
  const upload = connection.match(/bodyType\.equals\("file"\)\) \{([\s\S]*?)\} else if/)?.[1]
  assert.match(upload, /os\.write\(android\.util\.Base64\.decode\(body\.toString\(\)/)
  // `java.util.Base64` needs API 26; upstream skipped the write below it.
  assert.doesNotMatch(upload, /SDK_INT/)
})
